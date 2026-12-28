import { describe, expect, it } from 'vitest';

import { assertFreioPreventivo, FreioPreventivoError } from './freio-preventivo-envio';

const AGORA = new Date('2026-12-28T20:00:00Z');

function fakeSupabase(saude: Record<string, unknown> | null, recentes: unknown[] = []) {
  return {
    from(tabela: string) {
      const query: Record<string, unknown> = {};
      const chain = () => query;
      query.select = chain;
      query.eq = chain;
      query.in = chain;
      query.gte = chain;
      query.order = chain;
      query.limit = () => Promise.resolve({ data: recentes, error: null });
      query.maybeSingle = () =>
        Promise.resolve(
          tabela === 'channel_session_health'
            ? { data: saude, error: null }
            : { data: null, error: null },
        );
      return query;
    },
  } as never;
}

const base = {
  organizationId: 'org',
  channelSessionId: 'sessao',
  conversationId: 'conversa',
  provider: 'waha',
  actorType: 'ai_agent',
  lastInboundAt: null,
  requestId: 'req',
  agora: AGORA,
};

describe('assertFreioPreventivo', () => {
  it('hold preventivo pausa o proativo com erro adiável', async () => {
    const supabase = fakeSupabase({
      health_hold_active: true,
      health_hold_reason: 'numero_duplicado',
      health_held_at: AGORA.toISOString(),
      health_released_at: null,
    });
    await expect(assertFreioPreventivo(supabase, base)).rejects.toBeInstanceOf(FreioPreventivoError);
  });

  it('conversa ativa e humano passam mesmo com hold', async () => {
    const supabase = fakeSupabase({
      health_hold_active: true,
      health_hold_reason: 'ack_sem_entrega',
      health_held_at: AGORA.toISOString(),
      health_released_at: null,
    });
    await expect(
      assertFreioPreventivo(supabase, {
        ...base,
        lastInboundAt: new Date(AGORA.getTime() - 60_000).toISOString(),
      }),
    ).resolves.toBeUndefined();
    await expect(
      assertFreioPreventivo(supabase, { ...base, actorType: 'user' }),
    ).resolves.toBeUndefined();
  });

  it('go_live não barra na porta (só o follow-up do agente, como antes)', async () => {
    const supabase = fakeSupabase({
      health_hold_active: true,
      health_hold_reason: 'go_live',
      health_held_at: AGORA.toISOString(),
      health_released_at: null,
    });
    await expect(assertFreioPreventivo(supabase, base)).resolves.toBeUndefined();
  });

  it('retomada gradual: teto de conversas novas segura a próxima', async () => {
    const recentes = Array.from({ length: 5 }, (_, i) => ({
      conversation_id: `outra-${i}`,
      created_at: new Date(AGORA.getTime() - (i + 1) * 3_600_000).toISOString(),
    }));
    const supabase = fakeSupabase(
      {
        health_hold_active: false,
        health_hold_reason: 'ack_sem_entrega',
        health_held_at: new Date(AGORA.getTime() - 7_200_000).toISOString(),
        health_released_at: new Date(AGORA.getTime() - 3_600_000).toISOString(),
      },
      recentes,
    );
    await expect(assertFreioPreventivo(supabase, base)).rejects.toMatchObject({
      motivo: 'teto_retomada',
    });
  });

  it('risco combinado desacelera por espaçamento, não pausa de vez', async () => {
    const supabase = fakeSupabase(
      {
        health_hold_active: true,
        health_hold_reason: 'risco_combinado',
        health_held_at: AGORA.toISOString(),
        health_released_at: null,
      },
      [{ conversation_id: 'outra', created_at: new Date(AGORA.getTime() - 60_000).toISOString() }],
    );
    await expect(assertFreioPreventivo(supabase, base)).rejects.toMatchObject({
      motivo: 'espacamento_retomada',
    });
  });
});
