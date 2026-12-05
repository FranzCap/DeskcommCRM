import { describe, expect, it, vi } from "vitest";

import {
  carregarFunisDoAgente,
  marcarAbordadoNoKanban,
  registrarFollowUpEnviadoNoCard,
} from "./fila-b2b-kanban";

vi.mock("@/lib/leads/activity-emitter", () => ({
  emitLeadActivity: vi.fn(),
}));

import { emitLeadActivity } from "@/lib/leads/activity-emitter";

const ORG = "org-1";
const AGENTE = "22222222-2222-4222-2222-222222222222";
const CONTATO = "contact-1";
const LEAD = "lead-1";
const CFG = { supabase: {} as never };
const POOL = {} as never;

function entrada(overrides: Record<string, unknown> = {}) {
  return {
    organizationId: ORG,
    agentId: AGENTE,
    contactId: CONTATO,
    leadId: LEAD,
    queueItemId: "q-1",
    requestId: "req-1",
    ...overrides,
  };
}

/** O `applyLeadStateUpdate` que avançou de `new` para `contacted`. */
function aplicarQueAvanca() {
  return vi.fn(async () => ({
    ok: true as const,
    state: { stage: "contacted" },
    transition: { from: "new" as const, to: "contacted" as const },
    message: "estado atualizado",
  }));
}

describe("marcarAbordadoNoKanban — o envio marca contacted (parte C, item 2)", () => {
  it("new → contacted: avança o harness E espelha para Abordado D0, com os funis do agente", async () => {
    const aplicar = aplicarQueAvanca();
    const espelhar = vi.fn(async (..._args: unknown[]) => ({ ok: true as const }));
    const carregarFunis = vi.fn(async () => ["pipe-1"]);

    const res = await marcarAbordadoNoKanban(POOL, CFG, entrada(), {
      aplicarEstado: aplicar as never,
      espelhar: espelhar as never,
      carregarFunis: carregarFunis as never,
    });

    expect(res).toEqual({ avancou: true, espelhoOk: true });
    expect(aplicar).toHaveBeenCalledWith(
      POOL,
      { tenantId: ORG, leadId: CONTATO },
      { stage: "contacted" },
    );
    expect(carregarFunis).toHaveBeenCalledWith(POOL, ORG, AGENTE);
    expect(espelhar).toHaveBeenCalledWith(
      POOL,
      CFG,
      { tenantId: ORG, leadId: CONTATO, toStage: "contacted", pipelineIds: ["pipe-1"] },
    );
  });

  it("já em contacted: no-op idempotente — o espelho NEM é chamado", async () => {
    const aplicar = vi.fn(async () => ({
      ok: true as const,
      state: { stage: "contacted" },
      transition: null,
      message: "o lead já está em \"contacted\"",
    }));
    const espelhar = vi.fn(async () => ({ ok: true as const }));

    const res = await marcarAbordadoNoKanban(POOL, CFG, entrada(), {
      aplicarEstado: aplicar as never,
      espelhar: espelhar as never,
    });

    expect(res).toEqual({ avancou: false, espelhoOk: null, espelhoMotivo: "ja_em_contacted" });
    expect(espelhar).not.toHaveBeenCalled();
  });

  it("já além de contacted (qualifying): transição inválida NÃO regride nem lança — o envio segue", async () => {
    const aplicar = vi.fn(async () => ({
      ok: false as const,
      error: {
        code: "invalid_transition" as const,
        message: "transição de estágio inválida",
      },
    }));
    const espelhar = vi.fn(async () => ({ ok: true as const }));

    let res;
    await expect(
      (async () => {
        res = await marcarAbordadoNoKanban(POOL, CFG, entrada(), {
          aplicarEstado: aplicar as never,
          espelhar: espelhar as never,
        });
      })(),
    ).resolves.toBeUndefined();

    expect(res).toEqual({ avancou: false, espelhoOk: null, espelhoMotivo: "invalid_transition" });
    expect(espelhar).not.toHaveBeenCalled();
  });

  it("espelho recusado (sem_mapeamento): o harness fica, o card fica, nada lança", async () => {
    const espelhar = vi.fn(async () => ({
      ok: false as const,
      reason: "not_configured" as const,
      detail: 'nenhum estágio do pipeline declara agent_stage_hint = "contacted"',
    }));

    const res = await marcarAbordadoNoKanban(POOL, CFG, entrada(), {
      aplicarEstado: aplicarQueAvanca() as never,
      espelhar: espelhar as never,
      carregarFunis: (async () => ["pipe-1"]) as never,
    });

    expect(res).toEqual({ avancou: true, espelhoOk: false, espelhoMotivo: "not_configured" });
  });

  it("espelho lança exceção: não derruba o envio — vira motivo no retorno", async () => {
    const espelhar = vi.fn(async () => {
      throw new Error("banco fora");
    });

    const res = await marcarAbordadoNoKanban(POOL, CFG, entrada(), {
      aplicarEstado: aplicarQueAvanca() as never,
      espelhar: espelhar as never,
      carregarFunis: (async () => ["pipe-1"]) as never,
    });

    expect(res).toEqual({ avancou: true, espelhoOk: false, espelhoMotivo: "espelho_lancou_excecao" });
  });

  it("agente sem versão publicada (funis null): o harness avança, o espelho é pulado", async () => {
    const espelhar = vi.fn(async () => ({ ok: true as const }));

    const res = await marcarAbordadoNoKanban(POOL, CFG, entrada(), {
      aplicarEstado: aplicarQueAvanca() as never,
      espelhar: espelhar as never,
      carregarFunis: (async () => null) as never,
    });

    expect(res).toEqual({ avancou: true, espelhoOk: null, espelhoMotivo: "sem_funis_do_agente" });
    expect(espelhar).not.toHaveBeenCalled();
  });

  it("harness indisponível (aplicar lança): não derruba o envio", async () => {
    const aplicar = vi.fn(async () => {
      throw new Error("pool fora");
    });

    const res = await marcarAbordadoNoKanban(POOL, CFG, entrada(), {
      aplicarEstado: aplicar as never,
      espelhar: (vi.fn(async () => ({ ok: true as const }))) as never,
    });

    expect(res).toEqual({ avancou: false, espelhoOk: null, espelhoMotivo: "harness_indisponivel" });
  });

  it("sem contato: no-op com motivo — nunca tenta escrever lead_state", async () => {
    const aplicar = vi.fn(async () => ({
      ok: true as const,
      state: { stage: "contacted" },
      transition: { from: "new" as const, to: "contacted" as const },
      message: "estado atualizado",
    }));

    const res = await marcarAbordadoNoKanban(POOL, CFG, entrada({ contactId: null }), {
      aplicarEstado: aplicar as never,
    });

    expect(res).toEqual({ avancou: false, espelhoOk: null, espelhoMotivo: "sem_contato" });
    expect(aplicar).not.toHaveBeenCalled();
  });

  it("o espelho recebe o CONTACT_ID (não o crm_leads.id) como leadId", async () => {
    const espelhar = vi.fn(async (..._args: unknown[]) => ({ ok: true as const }));

    await marcarAbordadoNoKanban(POOL, CFG, entrada({ leadId: "lead-outro-id" }), {
      aplicarEstado: aplicarQueAvanca() as never,
      espelhar: espelhar as never,
      carregarFunis: (async () => ["pipe-1"]) as never,
    });

    // O funil do agente é por CONTATO; quem resolve "qual negócio" é o sync.
    expect(espelhar.mock.calls[0]?.[2]).toMatchObject({ leadId: CONTATO });
  });
});

describe("carregarFunisDoAgente", () => {
  it("devolve os pipeline_ids da versão publicada", async () => {
    const pool = {
      query: vi.fn(async () => ({ rows: [{ pipeline_ids: ["pipe-1", "pipe-2"] }] })),
    };

    await expect(carregarFunisDoAgente(pool as never, ORG, AGENTE)).resolves.toEqual(["pipe-1", "pipe-2"]);
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining("FROM ai_agents"), [ORG, AGENTE]);
  });

  it("sem versão publicada: null (espelho pulado, não erro)", async () => {
    const pool = { query: vi.fn(async () => ({ rows: [] })) } as never;

    await expect(carregarFunisDoAgente(pool, ORG, AGENTE)).resolves.toBeNull();
  });

  it("query falha: null (nunca lança)", async () => {
    const pool = {
      query: vi.fn(async () => {
        throw new Error("banco fora");
      }),
    } as never;

    await expect(carregarFunisDoAgente(pool, ORG, AGENTE)).resolves.toBeNull();
  });
});

describe("registrarFollowUpEnviadoNoCard — o follow-up enviado deixa linha na timeline (parte C, item 3)", () => {
  it("emite followup_sent com o agente como autor e o item como origem", async () => {
    vi.mocked(emitLeadActivity).mockResolvedValue({ ok: true });

    const ok = await registrarFollowUpEnviadoNoCard({} as never, {
      organizationId: ORG,
      agentId: AGENTE,
      contactId: CONTATO,
      leadId: LEAD,
      queueItemId: "q-1",
      requestId: "req-1",
    });

    expect(ok).toBe(true);
    expect(emitLeadActivity).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        organizationId: ORG,
        leadId: LEAD,
        contactId: CONTATO,
        type: "followup_sent",
        sourceModule: "fila-b2b",
        sourceId: "q-1",
        actor: expect.objectContaining({ type: "ai_agent", agent_id: AGENTE }),
      }),
    );
  });

  it("sem lead não há card para ancorar: nem tenta emitir", async () => {
    vi.mocked(emitLeadActivity).mockClear();

    const ok = await registrarFollowUpEnviadoNoCard({} as never, {
      organizationId: ORG,
      agentId: AGENTE,
      contactId: CONTATO,
      leadId: null,
      queueItemId: "q-1",
      requestId: "req-1",
    });

    expect(ok).toBe(false);
    expect(emitLeadActivity).not.toHaveBeenCalled();
  });

  it("falha da timeline não lança — o envio já saiu", async () => {
    vi.mocked(emitLeadActivity).mockResolvedValue({ ok: false, error: "insert falhou" });

    await expect(
      registrarFollowUpEnviadoNoCard({} as never, {
        organizationId: ORG,
        agentId: AGENTE,
        contactId: CONTATO,
        leadId: LEAD,
        queueItemId: "q-1",
        requestId: "req-1",
      }),
    ).resolves.toBe(false);
  });
});
