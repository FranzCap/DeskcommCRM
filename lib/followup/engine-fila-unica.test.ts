/**
 * FILA ÚNICA (PR 4) — divergência 1: falha do enqueue não mata o toque.
 *
 * Antes: o motor gravava `turn_enqueued` e, se a ponte lançasse (sem
 * campanha/tenant/lead), nunca re-enfileirava — a inscrição entrava em
 * recheck até o dead-man (~11h) e morria com `action_turn_never_completed`,
 * escondendo o motivo real.
 *
 * Agora: a falha grava `turn_discarded` (com o motivo), avança steps_taken,
 * relança (attempts/backoff valem) e o tick seguinte rearma o enqueue.
 * E quando a ponte enfileira na fila B2B, ela devolve `adiarAte` — o motor
 * estaciona a inscrição até lá em vez de gastar rechecks.
 */
import { describe, expect, it, vi } from "vitest";

import {
  avancarEnrollmentAtivo,
  type AdminClient,
  type FollowupJobRequest,
  type TickDeps,
} from "./engine";
import type { FlowGraph } from "./graph-schema";
import type { EnrollmentEventRef, EnrollmentRow } from "./node-handlers";

const NOW = new Date("2026-12-11T13:00:00.000Z");
const ESTACIONADO_ATE = new Date("2026-12-18T13:00:00.000Z");

const GRAFO = {
  nodes: [
    { id: "trigger-1", type: "trigger", config: { kind: "silence", min_silence_minutes: 2880 } },
    {
      id: "msg-1",
      type: "action",
      config: { mode: "text", body: "Oi! Conseguiu abrir a demonstração?" },
    },
    { id: "end-1", type: "end", config: { outcome: "exhausted" } },
  ],
  edges: [
    { id: "e1", source: "trigger-1", target: "msg-1", priority: 0, condition: { type: "always" } },
    { id: "e2", source: "msg-1", target: "end-1", priority: 0, condition: { type: "always" } },
  ],
} as unknown as FlowGraph;

function inscricao(overrides: Partial<EnrollmentRow> = {}): EnrollmentRow {
  return {
    id: "enr-1",
    organization_id: "org-1",
    pointer_id: "ptr-1",
    version_id: "ver-1",
    contact_id: "contact-1",
    conversation_id: "conv-1",
    current_node_id: "msg-1",
    status: "active",
    next_eval_at: NOW.toISOString(),
    claimed_until: null,
    attempts: 0,
    max_attempts: 5,
    last_error: null,
    steps_taken: 4,
    outcome: null,
    cancel_reason: null,
    started_at: "2026-12-09T13:00:00.000Z",
    completed_at: null,
    updated_at: NOW.toISOString(),
    ...overrides,
  };
}

function montarDb(eventos: EnrollmentEventRef[]) {
  const patches: Array<Record<string, unknown>> = [];
  const inseridos: Array<Record<string, unknown>> = [];
  const db = {
    assertAgenda: vi.fn(async () => {}),
    assertServiceBoundary: vi.fn(async () => {}),
    loadFlowGraph: vi.fn(async () => GRAFO),
    loadLeadFacts: vi.fn(async () => ({ lead_stage: null, tags: [] })),
    loadEnrollmentEvents: vi.fn(async () => eventos),
    loadFlowPointerName: vi.fn(async () => "Follow-up venda de sites"),
    insertEnrollmentEvent: vi.fn(async (evento: Record<string, unknown>) => {
      inseridos.push(evento);
      return { inserted: true };
    }),
    updateEnrollment: vi.fn(async (_id: string, _org: string, patch: Record<string, unknown>) => {
      patches.push(patch);
    }),
    insertDeadInboxItem: vi.fn(async () => {}),
  } as unknown as AdminClient;
  return { db, patches, inseridos };
}

describe("fila única — falha da ponte rearma o toque", () => {
  it("enqueue que lança grava turn_discarded com o motivo, avança steps e relança", async () => {
    const { db, patches, inseridos } = montarDb([]);
    const deps: TickDeps = {
      db,
      clock: () => NOW,
      enqueueJob: async () => {
        throw new Error("fila_b2b_sem_campanha");
      },
    };

    await expect(avancarEnrollmentAtivo(deps, inscricao())).rejects.toThrow(
      "fila_b2b_sem_campanha",
    );

    const descartado = inseridos.find((e) => e.event_type === "turn_discarded");
    expect(descartado).toBeDefined();
    expect(descartado?.payload).toMatchObject({
      reason: "fila_b2b_sem_campanha",
      source: "enqueue_failed",
    });
    expect(patches.some((p) => p.steps_taken === 5)).toBe(true);
  });

  it("tick seguinte (enqueued + discarded) rearma e enfileira de novo, estacionando", async () => {
    const eventos: EnrollmentEventRef[] = [
      {
        node_id: "msg-1",
        idempotency_key: "msg-1:4",
        event_type: "turn_enqueued",
        payload: { purpose: "send_message" },
      },
      {
        node_id: "msg-1",
        idempotency_key: "msg-1:4:descartado",
        event_type: "turn_discarded",
        payload: { reason: "fila_b2b_sem_campanha", source: "enqueue_failed" },
      },
    ];
    const { db, patches } = montarDb(eventos);
    const jobs: FollowupJobRequest[] = [];
    const deps: TickDeps = {
      db,
      clock: () => NOW,
      enqueueJob: async (job) => {
        jobs.push(job);
        return { adiarAte: ESTACIONADO_ATE };
      },
    };

    await avancarEnrollmentAtivo(deps, inscricao({ steps_taken: 5 }));

    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.payload.node_type).toBe("action");
    expect(jobs[0]?.payload.fixed_body).toBe("Oi! Conseguiu abrir a demonstração?");
    expect(patches.some((p) => p.next_eval_at === ESTACIONADO_ATE.toISOString())).toBe(true);
  });

  it("sem adiarAte, o comportamento antigo fica: recheck em 5 min", async () => {
    const { db, patches } = montarDb([]);
    const deps: TickDeps = { db, clock: () => NOW, enqueueJob: async () => {} };

    await avancarEnrollmentAtivo(deps, inscricao());

    const patch = patches.find((p) => p.next_eval_at);
    expect(patch?.next_eval_at).toBe(new Date(NOW.getTime() + 5 * 60_000).toISOString());
  });
});
