/**
 * Conserto do travamento do 92 (05/dez/2026) — o throttle dormia DENTRO da
 * transação segurando o lock do número, e a causa sumia no rollback.
 *
 * A cadeia dormia o espaçamento anti-ban (até ~12 min) DENTRO da transação,
 * com o `pg_advisory_xact_lock` do número na mão: todo outro envio do mesmo
 * número enfileirava atrás do lock, a espera passava dos 60 s do pool e o
 * rollback também estourava os 60 s — e o `AggregateError` do rollback
 * substituía a causa original, sem deixar trace nenhum. O turno morria, o
 * cliente ficava sem resposta e nenhum relatório via o caso (Splash).
 *
 * O que este arquivo mede (as 4 partes do conserto):
 * 1. o sono do throttle acontece FORA da transação, antes do `pool.connect()`;
 * 2. o lock disputado devolve 'adiado' rápido (orçamento de ~15 s), sem
 *    esperar na fila e sem chamar o envio;
 * 3. o trace é persistido mesmo quando o rollback falha — e o erro que sobe
 *    é o ORIGINAL, com os dois erros no log;
 * 4. o resíduo grande demais para dormir dentro faz rollback limpo, dorme
 *    fora e tenta 1 vez de novo; persistindo, vira 'adiado';
 * 5. a pré-leitura que falha não derruba o envio (fail-open — o gate dentro
 *    continua valendo).
 *
 * O relógio é fake (`vi.useFakeTimers` + `vi.setSystemTime`): o `sleep`
 * injetado avança o tempo, porque o "agora efetivo" da cadeia é `Date.now()`
 * — sem o avanço, o resíduo dentro seria o sono inteiro de novo e todo envio
 * com throttle terminaria 'adiado'.
 */
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  pacingGate,
  runBeforeSend,
  type RunBeforeSendArgs,
} from '@/lib/agent-engine/guardrails/before-send';

/** Quinta, 09:00 em São Paulo — dentro da janela de disparo (8–19h). */
const AGORA = new Date('2026-09-17T12:00:00.000Z');
const UM_MINUTO = 60_000;

/** Knobs do canal: throttle de 12 min + jitter de 140 s, janela 8–19h. */
const LINHA_KNOBS = {
  throttle_ms: 720_000,
  jitter_max_ms: 140_000,
  window_start_hour: 8,
  window_end_hour: 19,
  resposta_start_hour: 0,
  resposta_end_hour: 24,
  atraso_notar_ms: null,
  ms_por_caractere: null,
  atraso_minimo_ms: null,
  atraso_maximo_ms: null,
  allow_sunday: true,
  teto_so_abordagem: null,
  followup_daily_cap: null,
  prospeccao_dias: null,
  timezone: 'America/Sao_Paulo',
  warmup_daily_caps: null,
  number_activated_at: null,
  org_timezone: 'America/Sao_Paulo',
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(AGORA);
});

afterEach(() => {
  vi.useRealTimers();
});

interface MundoFake {
  pool: pg.Pool;
  cliente: pg.PoolClient;
  eventos: string[];
  /** Chaves do `pg_try_advisory_xact_lock`, na ordem — o escopo do lock (#82). */
  chavesDoLock: string[];
  log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
  /** O `sleep` injetado: registra e AVANÇA o relógio fake. */
  dormir: (ms: number) => Promise<void>;
}

/**
 * Pool + cliente fakes com o mesmo vocabulário do banco que a cadeia lê:
 * knobs do canal, estado do pacing (último envio) e o try-lock. A sequência
 * de `lastSentAt` é consumida em ordem pelas leituras de estado (pré-sono no
 * pool, gate dentro na transação, retry) — é ela que simula "outro envio
 * passou na frente entre a pré-leitura e o lock".
 */
function montarMundo(opcoes: {
  ultimosEnvios?: (Date | null)[];
  lockAdquirido?: boolean;
  rollbackLanca?: Error | null;
  preLeituraLanca?: boolean;
}): MundoFake {
  const eventos: string[] = [];
  const chavesDoLock: string[] = [];
  const ultimosEnvios = [...(opcoes.ultimosEnvios ?? [null])];
  const lockAdquirido = opcoes.lockAdquirido ?? true;
  const estadoTx = { aberta: false };

  const responderLeitura = (
    sql: string,
    params?: unknown[],
  ): { rows: unknown[]; rowCount: number } => {
    const s = sql.toLowerCase();
    if (s.includes('pg_try_advisory_xact_lock')) {
      if (typeof params?.[0] === 'string') chavesDoLock.push(params[0]);
      return { rows: [{ pg_try_advisory_xact_lock: lockAdquirido }], rowCount: 1 };
    }
    if (s.includes('from organizations o') && s.includes('channel_knobs')) {
      if (opcoes.preLeituraLanca === true && !estadoTx.aberta) {
        throw new Error('leitura de knobs fora da transação falhou');
      }
      return { rows: [LINHA_KNOBS], rowCount: 1 };
    }
    if (s.includes('last_sent_at')) {
      const ultimo = ultimosEnvios.length > 0 ? ultimosEnvios.shift() : ultimosEnvios[ultimosEnvios.length - 1];
      return {
        rows: [{ last_sent_at: ultimo ?? null, sent_today: '0', abordagens_today: '0' }],
        rowCount: 1,
      };
    }
    if (s.includes('insert into before_send_traces')) {
      return { rows: [{ id: 'trace-1' }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };

  const cliente = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      const s = String(sql).toLowerCase().trim();
      if (s === 'begin') estadoTx.aberta = true;
      if (s === 'commit' || s === 'rollback') {
        if (s === 'rollback' && opcoes.rollbackLanca) throw opcoes.rollbackLanca;
        estadoTx.aberta = false;
      }
      return responderLeitura(String(sql), params);
    }),
    release: vi.fn(),
  } as unknown as pg.PoolClient;

  const dormir = async (ms: number): Promise<void> => {
    eventos.push(`sono:${ms}`);
    vi.advanceTimersByTime(ms);
  };

  const pool = {
    connect: vi.fn(async () => {
      eventos.push('connect');
      return cliente;
    }),
    query: vi.fn(async (sql: string) => {
      const s = String(sql).toLowerCase().trim();
      if (/^(insert|update|delete)\b/.test(s)) eventos.push(`escrita:${s.slice(0, 40)}`);
      return responderLeitura(String(sql));
    }),
  } as unknown as pg.Pool;

  return {
    pool,
    cliente,
    eventos,
    chavesDoLock,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    dormir,
  };
}

function argsDoTurno(
  mundo: MundoFake,
  extras: Partial<RunBeforeSendArgs> = {},
): RunBeforeSendArgs {
  return {
    pool: mundo.pool,
    // O mundo guarda os mocks crus (os testes leem `.mock.calls` neles);
    // aqui, na borda, vira o `Logger` que a cadeia espera.
    log: mundo.log as unknown as RunBeforeSendArgs['log'],
    tenantId: '00000000-0000-4000-8000-000000000001',
    leadId: '00000000-0000-4000-8000-000000000002',
    jobId: '00000000-0000-4000-8000-000000000003',
    channelSessionId: '00000000-0000-4000-8000-000000000004',
    body: 'Olá! Segue o orçamento que você pediu.',
    optedOutThisTurn: false,
    crmDailyLimit: null,
    now: AGORA,
    rng: () => 0,
    sleep: mundo.dormir,
    gates: [pacingGate],
    send: async () => ({ kind: 'sent', idempotencyKey: 'k', messageId: 'm' }),
    ...extras,
  };
}

describe('conserto do before_send — o throttle dorme fora da transação', () => {
  it('o sono do throttle acontece ANTES do pool.connect(), e o envio sai', async () => {
    // Último envio há 11 min: o pré-sono pede 720000 + 140001 (jitter
    // máximo — `jitterOf(1.0)` é `jitterMaxMs + 1`) − 660000 = 200001 ms
    // fora; dentro, o resíduo zera.
    const mundo = montarMundo({
      ultimosEnvios: [new Date(AGORA.getTime() - 11 * UM_MINUTO)],
    });

    const r = await runBeforeSend(argsDoTurno(mundo));

    expect(r.status).toBe('sent');
    const posSono = mundo.eventos.findIndex((e) => e === 'sono:200001');
    const posConnect = mundo.eventos.indexOf('connect');
    expect(posSono, 'o pré-sono de 200 s não aconteceu').toBeGreaterThanOrEqual(0);
    expect(posConnect, 'nenhum connect aconteceu').toBeGreaterThanOrEqual(0);
    expect(posSono, 'o sono do throttle veio DEPOIS do connect — o lock já estava na mão').toBeLessThan(
      posConnect,
    );
  });

  it('resposta: sai na hora, sem dormir o throttle — mesmo com envio há 1 min', async () => {
    // Ordem do dono (09/dez/2026 14:24): resposta em conversa que já existe
    // é instantânea, sem limite. Último envio há 1 min: o disparo dormiria
    // 720000 + 140001 (jitter máximo) − 60000 = 800001 ms; a resposta não
    // dorme nada — nem o pré-sono fora da transação nem o resíduo dentro
    // dela (o gate calcula `waitMs: 0`, então não há `throttle_residual`).
    const mundo = montarMundo({
      ultimosEnvios: [new Date(AGORA.getTime() - 1 * UM_MINUTO)],
    });

    const r = await runBeforeSend(argsDoTurno(mundo, { resposta: true }));

    expect(r.status).toBe('sent');
    const sonos = mundo.eventos.filter((e) => e.startsWith('sono:'));
    expect(sonos, 'a resposta dormiu o throttle').toEqual([]);
    expect(mundo.eventos, 'a resposta não chegou ao envio').toContain('connect');
  });

  it('resposta com conversa declarada: o lock é DA CONVERSA, não do número', async () => {
    // #82 (10/dez/2026): o turno da Unit segurou o lock do número por 7 min
    // (sono entre bolhas) e outro lead do mesmo número teve 5 turnos falhados
    // com `lock_ocupado`. A resposta trava SÓ a conversa — os outros leads do
    // número não esperam por ela, nem são travados por ela.
    const mundo = montarMundo({});

    const r = await runBeforeSend(
      argsDoTurno(mundo, {
        resposta: true,
        conversationId: '00000000-0000-4000-8000-000000000005',
      }),
    );

    expect(r.status).toBe('sent');
    expect(mundo.chavesDoLock).toEqual(['conversa:00000000-0000-4000-8000-000000000005']);
  });

  it('disparo: o lock continua sendo DO NÚMERO — o freio do primeiro envio fica intacto', async () => {
    const mundo = montarMundo({});

    const r = await runBeforeSend(
      argsDoTurno(mundo, {
        conversationId: '00000000-0000-4000-8000-000000000005',
      }),
    );

    expect(r.status).toBe('sent');
    expect(mundo.chavesDoLock).toEqual(['00000000-0000-4000-8000-000000000004']);
  });

  it('resposta sem conversa declarada: cai no lock do número (fallback seguro)', async () => {
    const mundo = montarMundo({});

    const r = await runBeforeSend(argsDoTurno(mundo, { resposta: true }));

    expect(r.status).toBe('sent');
    expect(mundo.chavesDoLock).toEqual(['00000000-0000-4000-8000-000000000004']);
  });

  it('lock disputado: adiado rápido, sem chamar o envio, com trace marcador', async () => {
    const mundo = montarMundo({ lockAdquirido: false });
    const enviou = vi.fn(async () => ({ kind: 'sent' as const, idempotencyKey: 'k', messageId: 'm' }));

    const r = await runBeforeSend(argsDoTurno(mundo, { send: enviou }));

    expect(r.status).toBe('adiado');
    if (r.status === 'adiado') {
      expect(r.motivo).toBe('lock_ocupado');
      // 60 s de adiamento a partir de AGORA (o relógio fake já andou os
      // ~15 s do orçamento): o detentor do lock segura no máximo o resíduo
      // (≤ 5 s) + o envio — 60 s dá folga sem parar o lead.
      expect(r.nextAllowedAt.getTime() - Date.now()).toBe(60_000);
      expect(r.trace).toEqual([{ gate: 'cadeia_before_send', verdict: 'skipped', code: 'lock_ocupado' }]);
    }
    expect(enviou, 'o envio foi chamado com o lock disputado').not.toHaveBeenCalled();
    // 60 tentativas, sono de 250 ms ENTRE elas (59 sonos) = ~15 s de
    // orçamento, não espera sem teto.
    const sonos = mundo.eventos.filter((e) => e.startsWith('sono:')).map((e) => Number(e.slice(5)));
    expect(sonos.length, 'o poll do lock não tentou 60 vezes').toBe(59);
    expect(sonos.every((ms) => ms === 250), 'o poll não esperou 250 ms entre tentativas').toBe(true);
    // O trace marcador sobreviveu ao rollback (escrita autônoma no pool).
    expect(mundo.eventos.some((e) => e.includes('insert into before_send_traces'))).toBe(true);
  });

  it('envio que erra: o trace é persistido, e o erro que sobe é o original', async () => {
    const mundo = montarMundo({});
    await expect(
      runBeforeSend(
        argsDoTurno(mundo, {
          send: async () => {
            throw new Error('transporte fora');
          },
        }),
      ),
    ).rejects.toThrow('transporte fora');
    expect(mundo.eventos.some((e) => e.includes('insert into before_send_traces'))).toBe(true);
  });

  it('rollback que falha: o trace persiste, o log tem os DOIS erros e sobe o original', async () => {
    const mundo = montarMundo({ rollbackLanca: new Error('rollback explodiu') });
    await expect(
      runBeforeSend(
        argsDoTurno(mundo, {
          send: async () => {
            throw new Error('transporte fora');
          },
        }),
      ),
    ).rejects.toThrow('transporte fora');
    // O trace sobreviveu ao rollback que lançou (antes, o persistTrace nunca
    // rodava e o AggregateError substituía a causa).
    expect(mundo.eventos.some((e) => e.includes('insert into before_send_traces'))).toBe(true);
    const erros = mundo.log.error.mock.calls.map((c) => JSON.stringify(c));
    expect(
      erros.some((e) => e.includes('transporte fora') && e.includes('rollback explodiu')),
      'o log não trouxe o erro original E o do rollback',
    ).toBe(true);
  });

  it('resíduo grande: rollback limpo, sono fora, retry 1× e o envio sai', async () => {
    // Pré-sono lê 11 min atrás (sono de 200 s fora); na transação, outro
    // envio passou na frente (último = AGORA): resíduo de 520 s > 5 s.
    // O retry lê o mesmo AGORA, mas o relógio andou 200 s + 520 s — o
    // resíduo zerou e o envio sai.
    const mundo = montarMundo({
      ultimosEnvios: [
        new Date(AGORA.getTime() - 11 * UM_MINUTO),
        new Date(AGORA.getTime()),
        new Date(AGORA.getTime()),
      ],
    });

    const r = await runBeforeSend(argsDoTurno(mundo));

    expect(r.status).toBe('sent');
    // A ordem prova o conserto: sono fora → connect → rollback → sono fora → connect.
    // Os valores carregam o +1 do `jitterOf(1.0)` (`jitterMaxMs + 1`): o
    // pré-sono é 200001 ms, e o resíduo dentro é 720000 − 200001 = 519999 ms.
    const sonos = mundo.eventos.filter((e) => e.startsWith('sono:'));
    expect(sonos).toEqual(['sono:200001', 'sono:519999']);
    const idxSonoResiduo = mundo.eventos.indexOf('sono:519999');
    const connects = mundo.eventos
      .map((e, i) => (e === 'connect' ? i : -1))
      .filter((i) => i >= 0);
    expect(connects.length, 'o retry não tomou a 2ª conexão').toBe(2);
    expect(idxSonoResiduo, 'o sono do resíduo não veio entre as duas tentativas').toBeGreaterThan(
      connects[0]!,
    );
    expect(idxSonoResiduo, 'o sono do resíduo não veio entre as duas tentativas').toBeLessThan(
      connects[1]!,
    );
  });

  it('resíduo persistente na 2ª tentativa: adiado com throttle_residual', async () => {
    // O outro envio continua passando na frente: a cada leitura, o último
    // envio é o instante da leitura (AGORA, AGORA+200 s) — o resíduo nunca zera.
    const mundo = montarMundo({
      ultimosEnvios: [
        new Date(AGORA.getTime() - 11 * UM_MINUTO),
        new Date(AGORA.getTime()),
        new Date(AGORA.getTime() + 200_000),
      ],
    });

    const r = await runBeforeSend(argsDoTurno(mundo));

    expect(r.status).toBe('adiado');
    if (r.status === 'adiado') {
      expect(r.motivo).toBe('throttle_residual');
      expect(r.nextAllowedAt.getTime()).toBeGreaterThan(AGORA.getTime());
      expect(r.trace.length, 'o adiamento não deixou trace').toBeGreaterThan(0);
    }
    // Duas tentativas, nem uma a mais: o laço não re-tenta em infinito.
    const connects = mundo.eventos.filter((e) => e === 'connect').length;
    expect(connects).toBe(2);
  });

  it('pré-leitura que falha: fail-open — o envio sai pelo gate de dentro', async () => {
    const mundo = montarMundo({ preLeituraLanca: true });

    const r = await runBeforeSend(argsDoTurno(mundo));

    expect(r.status).toBe('sent');
    expect(
      mundo.log.warn.mock.calls.some((c) => String(c[0]).includes('pré-sono')),
      'a falha da pré-leitura não virou warn',
    ).toBe(true);
  });
});
