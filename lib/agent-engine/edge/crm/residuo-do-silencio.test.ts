import { beforeEach, expect, it, vi } from 'vitest';
import type pg from 'pg';

import {
  _reiniciarVarreduraDoResiduo,
  INTERVALO_DA_VARREDURA_MS,
  JANELA_DA_INBOUND_MS,
  JANELA_DO_SILENCIO_VENCIDO_MS,
  LOTE_DO_RESIDUO,
  varrerResiduoDoSilencio,
  varrerResiduoDoSilencioSeDevido,
} from './residuo-do-silencio';

/**
 * O resíduo do silêncio: inbound chegou durante o silêncio, o dispatch foi
 * consumido sem turno, o silêncio venceu e ninguém acordou a conversa.
 *
 * Como no resto do drain, o banco aqui é um dublê que registra o SQL: o que
 * este arquivo prova é que a varredura emite o dispatch certo e que cada
 * guarda está NA instrução que insere (não numa leitura anterior que outra
 * rodada poderia furar). A semântica das guardas contra linhas reais é a do
 * Postgres executando esse SQL.
 */

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const AGORA = new Date('2026-12-15T18:10:00.000Z');

const despertar = {
  id: 'evento-novo',
  organization_id: 'org1',
  conversation_id: 'conv1',
  inbound_message_id: 'msg1',
};

function poolFalso(opcoes: {
  despertados?: unknown[];
  trava?: boolean;
  falharNoInsert?: boolean;
} = {}) {
  const calls: string[] = [];
  const params: unknown[][] = [];
  const query = vi.fn().mockImplementation((sql: string, p?: unknown[]) => {
    calls.push(sql);
    params.push(p ?? []);
    if (sql.includes('pg_try_advisory_xact_lock')) {
      return { rows: [{ travou: opcoes.trava ?? true }] };
    }
    if (sql.includes('insert into event_log')) {
      if (opcoes.falharNoInsert) throw new Error('banco fora');
      return { rows: opcoes.despertados ?? [] };
    }
    return { rows: [] };
  });
  const release = vi.fn();
  const pool = {
    connect: vi.fn().mockResolvedValue({ query, release }),
  } as unknown as pg.Pool;
  const sqlDoInsert = () => calls.find((s) => s.includes('insert into event_log')) ?? '';
  const paramsDoInsert = () => params[calls.findIndex((s) => s.includes('insert into event_log'))];
  return { pool, calls, release, sqlDoInsert, paramsDoInsert };
}

beforeEach(() => {
  _reiniciarVarreduraDoResiduo();
  vi.clearAllMocks();
});

it('acorda o resíduo: emite UM dispatch com o payload da entrada, em transação travada', async () => {
  const { pool, calls, release, sqlDoInsert, paramsDoInsert } = poolFalso({
    despertados: [despertar],
  });
  const n = await varrerResiduoDoSilencio(pool, log as never, AGORA);

  expect(n).toBe(1);
  // Transação + advisory lock: dois workers não duplicam o despertar.
  expect(calls[0]).toBe('begin');
  expect(calls.some((s) => s.includes('pg_try_advisory_xact_lock'))).toBe(true);
  expect(calls.at(-1)).toBe('commit');
  expect(release).toHaveBeenCalledOnce();

  const sql = sqlDoInsert();
  expect(sql).toContain("'ai_agent.dispatch_requested'");
  expect(sql).toContain("'message'");
  // Mesmo payload do pedirDespachoDoAgente (pos-entrada), campo a campo.
  for (const campo of [
    'organization_id',
    'conversation_id',
    'contact_id',
    'channel_session_id',
    'inbound_message_id',
  ]) {
    expect(sql).toContain(`'${campo}'`);
  }
  expect(sql).toContain("'residuo_do_silencio'");
  // Janelas anti-backlog e lote pequeno vão como parâmetro, não literal solto.
  expect(paramsDoInsert()).toEqual([
    AGORA.toISOString(),
    JANELA_DO_SILENCIO_VENCIDO_MS,
    JANELA_DA_INBOUND_MS,
    LOTE_DO_RESIDUO,
    'active',
    expect.stringContaining('agradecemos'),
    expect.stringContaining('recado'),
  ]);
  expect(JANELA_DO_SILENCIO_VENCIDO_MS).toBe(24 * 60 * 60 * 1000);
  expect(JANELA_DA_INBOUND_MS).toBe(48 * 60 * 60 * 1000);
  expect(LOTE_DO_RESIDUO).toBeLessThanOrEqual(5);
  expect(log.info).toHaveBeenCalledWith(
    expect.stringContaining('resíduo do silêncio acordado'),
    expect.objectContaining({ conversation_id: 'conv1', inbound_message_id: 'msg1' }),
  );
});

it('não duplica com dispatch pendente/processando nem com turno já enfileirado', async () => {
  const { pool, sqlDoInsert } = poolFalso({ despertados: [] });
  const n = await varrerResiduoDoSilencio(pool, log as never, AGORA);

  expect(n).toBe(0);
  const sql = sqlDoInsert();
  // O dispatch adiado (PR #71) ou em voo bloqueia o despertar...
  expect(sql).toMatch(/event_type = 'ai_agent\.dispatch_requested'[\s\S]*status in \('pending', 'processing'\)/);
  expect(sql).toContain("e.payload->>'conversation_id' = c.id::text");
  expect(sql).toContain("e.payload->>'inbound_message_id' = ultima.id::text");
  // ...e um inbound_turn pendente/rodando da conversa também.
  expect(sql).toMatch(/job_queue j[\s\S]*kind = 'inbound_turn'[\s\S]*status in \('pending', 'running'\)/);
  // Um despertar por episódio: dispatch criado depois de o silêncio vencer
  // (desta varredura ou da entrada normal) impede reemitir a cada rodada.
  expect(sql).toMatch(/e\.created_at > c\.bot_silenced_until/);
});

it('outro worker varrendo (trava negada): pula a rodada sem inserir', async () => {
  const { pool, calls } = poolFalso({ trava: false, despertados: [despertar] });
  const n = await varrerResiduoDoSilencio(pool, log as never, AGORA);

  expect(n).toBe(0);
  expect(calls.some((s) => s.includes('insert into event_log'))).toBe(false);
  expect(calls.at(-1)).toBe('rollback');
});

it('não acorda conversa já respondida — mesma régua do drain', async () => {
  const { pool, sqlDoInsert } = poolFalso();
  await varrerResiduoDoSilencio(pool, log as never, AGORA);

  const sql = sqlDoInsert();
  // Outbound posterior que conta como resposta: não-failed e SEM
  // idempotency_key (envio da fila não cala o turno).
  expect(sql).toMatch(/direction = 'outbound'[\s\S]*status <> 'failed'/);
  expect(sql).toContain("not (m.metadata ? 'idempotency_key')");
  expect(sql).toContain('m.created_at > ultima.created_at');
  // A última inbound ignora reação (não tem turno próprio).
  expect(sql).toContain("m.type <> 'reaction'");
});

it("não acorda silêncio 'infinity' nem silêncio ainda vigente", async () => {
  const { pool, sqlDoInsert } = poolFalso();
  await varrerResiduoDoSilencio(pool, log as never, AGORA);

  const sql = sqlDoInsert();
  expect(sql).toContain("c.bot_silenced_until < 'infinity'::timestamptz");
  expect(sql).toContain('c.bot_silenced_until <= $1::timestamptz');
  expect(sql).toContain('c.bot_silenced_until is not null');
});

it('não acorda backlog velho: silêncio vencido há mais de 24h ou inbound há mais de 48h', async () => {
  const { pool, sqlDoInsert } = poolFalso();
  await varrerResiduoDoSilencio(pool, log as never, AGORA);

  const sql = sqlDoInsert();
  expect(sql).toContain(
    'c.bot_silenced_until > $1::timestamptz - make_interval(secs => $2 / 1000.0)',
  );
  expect(sql).toContain(
    'ultima.created_at >= $1::timestamptz - make_interval(secs => $3 / 1000.0)',
  );
  // Inbound depois do silêncio tem dispatch próprio — não é resíduo.
  expect(sql).toContain("ultima.created_at <= c.bot_silenced_until + interval '2 minutes'");
  // Quem venceu há mais tempo sai primeiro: é quem está perto de sair da janela.
  expect(sql).toContain('order by c.bot_silenced_until asc');
  expect(sql).toContain('limit $4');
});

it('não acorda encerramento/recusa durante o silêncio (vigia 11:27)', async () => {
  const { pool, sqlDoInsert } = poolFalso();
  await varrerResiduoDoSilencio(pool, log as never, AGORA);
  const sql = sqlDoInsert();
  expect(sql).toContain("coalesce(ultima.body, '') !~* $6");
});

it('não acorda confirmação automática de recado durante o silêncio (vigia 12:27)', async () => {
  const { pool, sqlDoInsert, paramsDoInsert } = poolFalso();
  await varrerResiduoDoSilencio(pool, log as never, AGORA);
  const sql = sqlDoInsert();
  expect(sql).toContain("coalesce(ultima.body, '') !~* $7");
  expect(paramsDoInsert()?.[6]).toContain('registrad');
});

it('não acorda grupo, conversa encerrada, org parada/external, canal desligado, force_human, opt-out ou dono humano', async () => {
  const { pool, sqlDoInsert } = poolFalso();
  await varrerResiduoDoSilencio(pool, log as never, AGORA);

  const sql = sqlDoInsert();
  expect(sql).toContain('c.is_group = false');
  expect(sql).toContain("c.status in ('open', 'pending', 'claimed', 'ai_handling')");
  expect(sql).toContain('o.status = $5');
  expect(sql).toContain("(o.settings->>'ai_dispatch_mode') is distinct from 'external'");
  expect(sql).toContain("coalesce(cs.metadata->'disabled', 'false'::jsonb) <> 'true'::jsonb");
  expect(sql).toContain('coalesce(ct.force_human, false) = false');
  expect(sql).toContain('coalesce(ct.ai_opt_out, false) = false');
  // coalesce: assignee_kind NULL é o caso comum (sem dono) e não pode
  // virar NULL na guarda — medido na You Mentorias, que sumia da varredura.
  expect(sql).toContain("coalesce(c.assignee_kind, '') = 'user'");
  expect(sql).toContain("c.metadata->'ai_com_dono'");
});

it('freio de frequência: no máximo uma varredura por minuto por processo', async () => {
  const { pool } = poolFalso({ despertados: [despertar] });
  const primeira = await varrerResiduoDoSilencioSeDevido(pool, log as never, AGORA);
  const segunda = await varrerResiduoDoSilencioSeDevido(
    pool,
    log as never,
    new Date(AGORA.getTime() + INTERVALO_DA_VARREDURA_MS - 1),
  );
  const terceira = await varrerResiduoDoSilencioSeDevido(
    pool,
    log as never,
    new Date(AGORA.getTime() + INTERVALO_DA_VARREDURA_MS),
  );

  expect(primeira).toBe(1);
  expect(segunda).toBeNull();
  expect(terceira).toBe(1);
});

it('falha da varredura não lança: rollback, warn e zero — o drain segue', async () => {
  const { pool, calls, release } = poolFalso({ falharNoInsert: true });
  const n = await varrerResiduoDoSilencio(pool, log as never, AGORA);

  expect(n).toBe(0);
  expect(calls).toContain('rollback');
  expect(release).toHaveBeenCalledOnce();
  expect(log.warn).toHaveBeenCalledWith(
    expect.stringContaining('varredura do resíduo do silêncio falhou'),
    expect.objectContaining({ error: 'banco fora' }),
  );
});
