/**
 * A trava de número novo (born-held) não pode travar um número que já opera.
 *
 * A linha de saúde pode nascer tarde — a sessão caiu e voltou, ou o tick a
 * criou na observação do FAILED — e o tick a trataria como recém-nascida:
 * hold go_live + item na Central, sem saída automática. O número que já
 * enviou de verdade (sent/delivered/read) libera sozinho no próximo tick,
 * com o item fechado; o número genuinamente novo continua travado até o
 * humano liberar. A régua é a saída real, a mesma da migration 0793 (b),
 * sem o limite de 31 dias.
 */
import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';

import { channelHealthTick, sessaoJaOperou } from './circuit';
import type { Logger } from '../obs/logger';

const ORG = '0be7a70b-2574-4000-8000-000000000001';
const SESSAO = '0be7a70b-2574-4000-8000-000000000002';
const LOG: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

describe('sessaoJaOperou', () => {
  it('conta saída real: a régua é direction outbound + status sent/delivered/read', async () => {
    const query = vi.fn(async () => ({ rows: [{ operou: true }] }));
    expect(await sessaoJaOperou({ query } as never, ORG, SESSAO)).toBe(true);
    const [sql, valores] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toMatch(/from messages/);
    expect(sql).toMatch(/direction = 'outbound'/);
    expect(sql).toMatch(/status in \('sent', 'delivered', 'read'\)/);
    expect(valores).toEqual([ORG, SESSAO]);
  });

  it('sem saída real, ou sem linha: false', async () => {
    expect(await sessaoJaOperou({ query: async () => ({ rows: [{ operou: false }] }) } as never, ORG, SESSAO)).toBe(false);
    expect(await sessaoJaOperou({ query: async () => ({ rows: [] }) } as never, ORG, SESSAO)).toBe(false);
  });

  it('banco fora: o erro propaga (dentro da transação do tick, engolir não liberaria a trava)', async () => {
    const quebrado = { query: async () => Promise.reject(new Error('conexão caiu')) };
    await expect(sessaoJaOperou(quebrado as never, ORG, SESSAO)).rejects.toThrow('conexão caiu');
  });
});

interface LinhaDeSaude {
  health_hold_active: boolean;
  has_open_item: boolean;
}

/** Cliente da transação da sessão: responde por trecho do SQL e grava os comandos. */
function clienteFalso(opts: { operou: boolean; saude: LinhaDeSaude }) {
  const comandos: string[] = [];
  const query = vi.fn(async (sql: string) => {
    const s = String(sql);
    comandos.push(s);
    const min = s.toLowerCase();
    if (min === 'begin' || min === 'commit' || min === 'rollback') return { rows: [], rowCount: 0 };
    if (min.includes('for update')) {
      return {
        rows: [
          {
            health_hold_active: opts.saude.health_hold_active,
            health_released_at: null,
            cooldown_elapsed: true,
            has_open_item: opts.saude.has_open_item,
          },
        ],
        rowCount: 1,
      };
    }
    if (min.includes('select exists') && min.includes('from messages')) {
      return { rows: [{ operou: opts.operou }], rowCount: 1 };
    }
    if (min.includes('select locale from organizations')) return { rows: [{ locale: 'pt-BR' }], rowCount: 1 };
    if (min.includes("metadata->>'social_platform'")) return { rows: [{ rede: null }], rowCount: 1 };
    if (min.includes('update channel_session_health')) return { rows: [], rowCount: 1 };
    if (min.includes('update agent_inbox_items')) return { rows: [], rowCount: 1 };
    if (min.includes('insert into agent_inbox_items')) return { rows: [], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
  return { query, release: vi.fn(), comandos };
}

function poolFalso(clienteAvaliacao: ReturnType<typeof clienteFalso>) {
  // o 2º connect é o da liberação de jobs retidos (enforceHolds, no fim do tick).
  const clienteLiberacao = {
    query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    release: vi.fn(),
  };
  return {
    connect: vi.fn().mockResolvedValueOnce(clienteAvaliacao).mockResolvedValue(clienteLiberacao),
    // espelho, knobs e taxas: tudo no pool; a transação da sessão é do cliente.
    query: vi.fn(async (sql: string) => {
      const s = String(sql).toLowerCase();
      if (s.includes('from channel_session_health')) {
        return { rows: [{ organization_id: ORG, channel_session_id: SESSAO }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }),
  } as unknown as pg.Pool;
}

const tem = (comandos: string[], trecho: string): boolean =>
  comandos.some((c) => c.toLowerCase().includes(trecho.toLowerCase()));

describe('channelHealthTick — número que já operou libera sozinho', () => {
  it('trava ativa + item aberto + saída real: libera e fecha o item, sem reescrever nada', async () => {
    const cliente = clienteFalso({ operou: true, saude: { health_hold_active: true, has_open_item: true } });
    const tick = await channelHealthTick(poolFalso(cliente), LOG);

    expect(tick).toMatchObject({ evaluated: 1, held: 0, released: 1 });
    expect(LOG.error).not.toHaveBeenCalled();
    expect(tem(cliente.comandos, 'health_released_at = now()')).toBe(true);
    expect(tem(cliente.comandos, "status = 'resolved'")).toBe(true);
    expect(tem(cliente.comandos, 'insert into agent_inbox_items')).toBe(false);
    expect(tem(cliente.comandos, "severity = 'warn'")).toBe(false);
    expect(tem(cliente.comandos, 'health_hold_active = true')).toBe(false);
    expect(cliente.comandos[0]).toBe('begin');
    expect(cliente.comandos.at(-1)).toBe('commit');
  });

  it('trava ainda nem engatou + saída real: libera sem engatar nem abrir item', async () => {
    const cliente = clienteFalso({ operou: true, saude: { health_hold_active: false, has_open_item: false } });
    const tick = await channelHealthTick(poolFalso(cliente), LOG);

    expect(tick).toMatchObject({ evaluated: 1, held: 0, released: 1 });
    expect(tem(cliente.comandos, 'insert into agent_inbox_items')).toBe(false);
    expect(tem(cliente.comandos, 'health_hold_active = true')).toBe(false);
    expect(tem(cliente.comandos, 'health_released_at = now()')).toBe(true);
  });

  it('trava ativa + sem item aberto + saída real: libera (o resolve não casa item nenhum)', async () => {
    const cliente = clienteFalso({ operou: true, saude: { health_hold_active: true, has_open_item: false } });
    const tick = await channelHealthTick(poolFalso(cliente), LOG);

    expect(tick).toMatchObject({ evaluated: 1, held: 0, released: 1 });
    expect(tem(cliente.comandos, 'insert into agent_inbox_items')).toBe(false);
  });
});

describe('channelHealthTick — número genuinamente novo continua travado', () => {
  it('trava ativa + item aberto + sem saída: mantém a trava e reescreve o item', async () => {
    const cliente = clienteFalso({ operou: false, saude: { health_hold_active: true, has_open_item: true } });
    const tick = await channelHealthTick(poolFalso(cliente), LOG);

    expect(tick).toMatchObject({ evaluated: 1, held: 0, released: 0 });
    expect(tem(cliente.comandos, 'health_released_at = now()')).toBe(false);
    expect(tem(cliente.comandos, "status = 'resolved'")).toBe(false);
    expect(tem(cliente.comandos, "severity = 'warn'")).toBe(true);
  });

  it('trava ainda nem engatou + sem saída: engata a trava e abre o item', async () => {
    const cliente = clienteFalso({ operou: false, saude: { health_hold_active: false, has_open_item: false } });
    const tick = await channelHealthTick(poolFalso(cliente), LOG);

    expect(tick).toMatchObject({ evaluated: 1, held: 1, released: 0, alerts: 1 });
    expect(tem(cliente.comandos, 'health_hold_active = true')).toBe(true);
    expect(tem(cliente.comandos, 'insert into agent_inbox_items')).toBe(true);
    expect(tem(cliente.comandos, 'health_released_at = now()')).toBe(false);
  });

  it('trava ativa + sem item aberto + sem saída: libera sozinho (caminho de antes, sem regressão)', async () => {
    const cliente = clienteFalso({ operou: false, saude: { health_hold_active: true, has_open_item: false } });
    const tick = await channelHealthTick(poolFalso(cliente), LOG);

    expect(tick).toMatchObject({ evaluated: 1, held: 0, released: 1 });
    expect(tem(cliente.comandos, 'insert into agent_inbox_items')).toBe(false);
    expect(tem(cliente.comandos, "status = 'resolved'")).toBe(false);
  });
});
