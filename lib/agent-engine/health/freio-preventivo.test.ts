import { describe, expect, it } from 'vitest';

import { HEALTH_DEFAULTS } from './defaults';
import {
  decidirFreioPreventivo,
  decidirRetomada,
  ehEnvioProativo,
  mascararNumero,
  retomadaGradualAte,
  type SinaisDoNumero,
} from './freio-preventivo';

const LIMPO: SinaisDoNumero = {
  matureSends: 77,
  undelivered: 0,
  attempts: 106,
  sendErrors: 0,
  sessionExitsWindow: 0,
  sessionExits24h: 2,
  proactiveLastHour: 0,
  sends24h: 201,
  ageDays: 35,
  duplicateWorkingSessions: 0,
  undeliveredConversations: 0,
  abruptExits24h: 0,
  transitions24h: 4,
  proactiveConversations24h: 11,
  throttleMs: null,
};

describe('decidirFreioPreventivo', () => {
  it('número limpo (central real, 28/dez) não dispara', () => {
    expect(decidirFreioPreventivo(LIMPO, HEALTH_DEFAULTS)).toBeNull();
  });

  it('ack0 repetido dispara: 4 sem entrega em 38 maduros (número real, 28/dez)', () => {
    const d = decidirFreioPreventivo(
      { ...LIMPO, matureSends: 38, undelivered: 4, undeliveredConversations: 2, attempts: 38 },
      HEALTH_DEFAULTS,
    );
    expect(d?.reason).toBe('ack_sem_entrega');
  });

  it('ack0 em amostra rasa não dispara', () => {
    expect(
      decidirFreioPreventivo(
        { ...LIMPO, matureSends: 3, undelivered: 3, undeliveredConversations: 3, attempts: 3, sessionExits24h: 0 },
        HEALTH_DEFAULTS,
      ),
    ).toBeNull();
    // Bolhas para a MESMA pessoa não inflam: 4 ack0 numa conversa só não dispara.
    expect(
      decidirFreioPreventivo(
        { ...LIMPO, matureSends: 38, undelivered: 4, undeliveredConversations: 1, attempts: 38, sessionExits24h: 0 },
        HEALTH_DEFAULTS,
      ),
    ).toBeNull();
  });

  it('erro de envio repetido dispara', () => {
    const d = decidirFreioPreventivo(
      { ...LIMPO, attempts: 20, sendErrors: 3 },
      HEALTH_DEFAULTS,
    );
    expect(d?.reason).toBe('erro_envio');
  });

  it('sessão instável dispara por quedas em 24h e na janela', () => {
    expect(decidirFreioPreventivo({ ...LIMPO, sessionExits24h: 3 }, HEALTH_DEFAULTS)?.reason).toBe(
      'sessao_instavel',
    );
    expect(
      decidirFreioPreventivo({ ...LIMPO, sessionExits24h: 2, sessionExitsWindow: 2 }, HEALTH_DEFAULTS)
        ?.reason,
    ).toBe('sessao_instavel');
  });

  it('rajada proativa dispara', () => {
    expect(decidirFreioPreventivo({ ...LIMPO, proactiveLastHour: 8 }, HEALTH_DEFAULTS)?.reason).toBe(
      'rajada_proativa',
    );
  });

  it('número novo com volume de velho dispara; número velho com o mesmo volume, não', () => {
    expect(
      decidirFreioPreventivo({ ...LIMPO, ageDays: 0.4, sends24h: 43 }, HEALTH_DEFAULTS)?.reason,
    ).toBe('numero_novo_volume');
    expect(decidirFreioPreventivo({ ...LIMPO, ageDays: 35, sends24h: 43 }, HEALTH_DEFAULTS)).toBeNull();
  });
});

describe('ehEnvioProativo', () => {
  const agora = new Date('2026-12-28T20:00:00Z');
  it('humano manual nunca é proativo', () => {
    expect(ehEnvioProativo({ actorType: 'user', lastInboundAt: null, agora })).toBe(false);
  });
  it('quem nunca escreveu é proativo', () => {
    expect(ehEnvioProativo({ actorType: 'ai_agent', lastInboundAt: null, agora })).toBe(true);
  });
  it('conversa ativa (escreveu há 1h) não é proativo; há 25h é', () => {
    expect(
      ehEnvioProativo({ actorType: 'ai_agent', lastInboundAt: new Date(agora.getTime() - 3_600_000), agora }),
    ).toBe(false);
    expect(
      ehEnvioProativo({
        actorType: 'ai_agent',
        lastInboundAt: new Date(agora.getTime() - 25 * 3_600_000),
        agora,
      }),
    ).toBe(true);
  });
});

describe('decidirRetomada', () => {
  const liberadoEm = new Date('2026-12-28T20:00:00Z');
  const ate = retomadaGradualAte(liberadoEm, HEALTH_DEFAULTS);
  const base = {
    retomadaAte: ate,
    conversasNovasNaRetomada: 0,
    ultimaConversaNovaEm: null,
    mesmaConversaRecente: false,
    knobs: HEALTH_DEFAULTS,
  };

  it('primeira conversa nova sai; a seguinte espera o espaçamento maior', () => {
    expect(decidirRetomada({ ...base, agora: liberadoEm }).liberado).toBe(true);
    const d = decidirRetomada({
      ...base,
      agora: new Date(liberadoEm.getTime() + 60_000),
      conversasNovasNaRetomada: 1,
      ultimaConversaNovaEm: liberadoEm,
    });
    expect(d.liberado).toBe(false);
    if (!d.liberado) expect(d.liberaEm.getTime() - liberadoEm.getTime()).toBe(HEALTH_DEFAULTS.resumeSpacingMs);
  });

  it('teto da retomada segura até o fim da janela', () => {
    const d = decidirRetomada({
      ...base,
      agora: liberadoEm,
      conversasNovasNaRetomada: HEALTH_DEFAULTS.resumeProactiveCap,
    });
    expect(d).toEqual({ liberado: false, liberaEm: ate, motivo: 'teto_retomada' });
  });

  it('bolha da mesma conversa não espera; depois da janela tudo volta ao normal', () => {
    expect(
      decidirRetomada({
        ...base,
        agora: liberadoEm,
        conversasNovasNaRetomada: 99,
        mesmaConversaRecente: true,
      }).liberado,
    ).toBe(true);
    expect(
      decidirRetomada({ ...base, agora: ate, conversasNovasNaRetomada: 99 }).liberado,
    ).toBe(true);
  });
});

describe('mascararNumero', () => {
  it('só os 4 últimos dígitos', () => {
    expect(mascararNumero('5541999994105')).toBe('••••4105');
    expect(mascararNumero(null)).toBe('número sem identificação');
  });
});

describe('lista de reasons espelhada na fila', () => {
  it('queue.ts lista os mesmos reasons do freio (sem import de runtime lá)', async () => {
    const { readFileSync } = await import('node:fs');
    const { FREIO_PREVENTIVO_REASONS } = await import('./defaults');
    const fila = readFileSync(new URL('../queue/queue.ts', import.meta.url), 'utf8');
    for (const reason of FREIO_PREVENTIVO_REASONS.filter((r) => r !== 'risco_combinado')) {
      expect(fila).toContain(`'${reason}'`);
    }
    expect(fila).not.toContain("'risco_combinado'");
  });
});


describe('camadas da auditoria 28/dez', () => {
  it('número duplicado pausa, mesmo com todo o resto limpo', () => {
    const d = decidirFreioPreventivo({ ...LIMPO, duplicateWorkingSessions: 1 }, HEALTH_DEFAULTS);
    expect(d).toMatchObject({ reason: 'numero_duplicado', nivel: 'pausa' });
  });

  it('central teto estourado + 2 quedas desacelera, não pausa', () => {
    const d = decidirFreioPreventivo(
      { ...LIMPO, proactiveConversations24h: 26, sessionExits24h: 2 },
      HEALTH_DEFAULTS,
    );
    expect(d).toMatchObject({ reason: 'risco_combinado', nivel: 'desacelera' });
  });

  it('sinal mole sozinho não faz nada', () => {
    expect(
      decidirFreioPreventivo({ ...LIMPO, proactiveConversations24h: 26, sessionExits24h: 0 }, HEALTH_DEFAULTS),
    ).toBeNull();
  });

  it('trial throttle 15s + flapping desacelera; queda abrupta repetida pausa', () => {
    expect(
      decidirFreioPreventivo(
        {
          ...LIMPO,
          ageDays: 5,
          throttleMs: 15_000,
          proactiveConversations24h: 6,
          transitions24h: 6,
          sessionExits24h: 0,
        },
        HEALTH_DEFAULTS,
      )?.nivel,
    ).toBe('desacelera');
    expect(
      decidirFreioPreventivo({ ...LIMPO, abruptExits24h: 2 }, HEALTH_DEFAULTS)?.reason,
    ).toBe('sessao_instavel');
  });
});
