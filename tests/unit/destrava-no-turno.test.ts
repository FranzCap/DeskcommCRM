import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * O DESTRAVE NO TURNO, NA LIGAÇÃO — a guarda que pula o turno tenta devolver
 * antes de desistir.
 *
 * O que se prova (sem rodar o turno inteiro — o `filtro-de-palavra-chave-
 * no-turno.test.ts` prova o par guarda+turno com o turno de verdade):
 * - handoff vencido: destrava (true), chama a devolução injetada e abre o
 *   aviso da Central com o tempo parado e o prazo;
 * - dentro do prazo: não destrava (false), não chama nada;
 * - erro de leitura ou da devolução: NÃO lança — volta false e loga, e o turno
 *   é pulado como antes (o cron continua sendo a rede de segurança).
 */

const avisar = vi.fn();
vi.mock("@/lib/escalacao/aviso-de-handoff-parado", () => ({
  avisarHandoffParado: (...a: unknown[]) => avisar(...a),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));

import { tentarDestravarHandoffNoTurno } from "@/lib/agent-engine/agent/inbound-turn";

const ORG = "22222222-2222-4222-8222-222222222222";
const SESSAO = "33333333-3333-4333-8333-333333333333";
const CONVERSA = "44444444-4444-4444-8444-444444444444";
const AGORA = Date.parse("2026-12-03T12:00:00Z");
const min = (n: number) => new Date(AGORA - n * 60_000).toISOString();

const devolver = vi.fn(async () => ({ ok: true as const }));
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

function fakePool(minutosParada: number) {
  const query = vi.fn(async (sql: string): Promise<{ rows: Array<Record<string, unknown>> }> => {
    if (sql.includes("channel_routing_policies")) return { rows: [] };
    if (sql.includes("from conversations")) {
      return {
        rows: [
          {
            id: CONVERSA,
            organization_id: ORG,
            channel_session_id: SESSAO,
            status: "pending",
            assignee_kind: "user",
            assigned_to_user_id: null,
            assigned_at: null,
            bot_silenced_until: "infinity",
            last_handoff_at: min(minutosParada),
            last_outbound_at: null,
            status_changed_at: min(minutosParada),
            metadata: {},
          },
        ],
      };
    }
    if (sql.includes("from organizations")) {
      return { rows: [{ settings: { routing: { handoff_return_after_minutes: 60 } } }] };
    }
    if (sql.includes("from ai_agents")) return { rows: [{ existe: 1 }] };
    return { rows: [] };
  });
  return { query } as never;
}

const deps = { log, devolverHandoffVencido: devolver } as never;

beforeEach(() => {
  devolver.mockClear();
  avisar.mockClear();
  log.info.mockClear();
  log.warn.mockClear();
});

describe("tentarDestravarHandoffNoTurno", () => {
  it("vencido: destrava, devolve e avisa a Central", async () => {
    const destravou = await tentarDestravarHandoffNoTurno(deps, fakePool(61), {
      organizationId: ORG,
      conversationId: CONVERSA,
      agoraMs: AGORA,
      jobId: "job-1",
    });
    expect(destravou).toBe(true);
    expect(devolver).toHaveBeenCalledTimes(1);
    expect(avisar).toHaveBeenCalledTimes(1);
    expect(avisar.mock.calls[0]?.[1]).toEqual({
      organizationId: ORG,
      conversationId: CONVERSA,
      minutosParado: 61,
      prazoMinutos: 60,
    });
  });

  it("dentro do prazo: não destrava, não devolve, não avisa", async () => {
    const destravou = await tentarDestravarHandoffNoTurno(deps, fakePool(20), {
      organizationId: ORG,
      conversationId: CONVERSA,
      agoraMs: AGORA,
      jobId: "job-1",
    });
    expect(destravou).toBe(false);
    expect(devolver).not.toHaveBeenCalled();
    expect(avisar).not.toHaveBeenCalled();
  });

  it("erro de leitura: não lança, volta false e loga", async () => {
    const poolQuebrado = { query: vi.fn(async () => { throw new Error("banco fora do ar"); }) } as never;
    const destravou = await tentarDestravarHandoffNoTurno(deps, poolQuebrado, {
      organizationId: ORG,
      conversationId: CONVERSA,
      agoraMs: AGORA,
      jobId: "job-1",
    });
    expect(destravou).toBe(false);
    expect(devolver).not.toHaveBeenCalled();
    expect(avisar).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
  });
});
