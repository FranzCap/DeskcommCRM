import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { validarEnvioItemFilaB2B, type ReservedQueueItem } from "./fila-b2b-store";
import { ProspectingError } from "./provider";

function makeItem(overrides: Partial<ReservedQueueItem> = {}): ReservedQueueItem {
  return {
    id: "item-1",
    organization_id: "org-1",
    tenant_id: 2,
    lead_id: "lead-1",
    origin: "site_gerado",
    finalidade: "abordagem_inicial",
    priority: 1,
    campaign_id: "camp-1",
    channel_session_id: "chan-1",
    agent_id: "agent-1",
    contact_id: "contact-1",
    conversation_id: "conv-1",
    site_url: "https://app.seunegociofralib.site/sites/2/demo/",
    external_id: null,
    indicacao: null,
    reference: "ref-1",
    attempts: 1,
    ...overrides,
  };
}

function makeMockDb(opts: {
  campaignStatus?: string;
  contact?: Record<string, unknown> | null;
  conversation?: Record<string, unknown> | null;
  orgStatus?: string;
  /** Linha de `webhook_sources` da campanha (`null` = nenhuma fonte aponta para ela). */
  fonteFila?: Record<string, unknown> | null;
  /** Estágio do agente (`lead_state.stage`); ausente = sem linha. */
  estadoDoLead?: string | null;
} = {}) {
  const {
    campaignStatus = "running",
    contact = {
      id: "contact-1",
      is_blocked: false,
      ai_opt_out: false,
      force_human: false,
      is_personal: false,
      tags: [],
      consent: {},
    },
    conversation = {
      status: "open",
      last_inbound_at: null,
      last_outbound_at: null,
      assigned_to_user_id: null,
      bot_silenced_until: null,
    },
    orgStatus = "active",
    fonteFila = null,
    estadoDoLead = null,
  } = opts;

  return {
    from(table: string) {
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: () => chain,
        is: () => chain,
        maybeSingle: async () => {
          if (table === "prospecting_campaigns") return { data: { status: campaignStatus }, error: null };
          if (table === "contacts") return { data: contact, error: null };
          if (table === "conversations") return { data: conversation, error: null };
          if (table === "organizations") {
            return { data: { id: "org-1", status: orgStatus, suspended_at: null, redacted_at: null }, error: null };
          }
          if (table === "webhook_sources") return { data: fonteFila, error: null };
          if (table === "lead_state")
            return { data: estadoDoLead ? { stage: estadoDoLead } : null, error: null };
          return { data: null, error: null };
        },
        then: (resolve: (v: unknown) => void) => {
          if (table === "tags") return Promise.resolve({ data: [], error: null }).then(resolve);
          return Promise.resolve({ data: [], error: null }).then(resolve);
        },
      };
      return chain;
    },
  } as never;
}

describe("validarEnvioItemFilaB2B", () => {
  it("aprova item com campaign_id, contact_id e conversation_id válidos", async () => {
    await expect(validarEnvioItemFilaB2B(makeMockDb(), makeItem())).resolves.toBeUndefined();
  });

  it("falha com dados_de_envio_incompletos quando campaign_id é nulo", async () => {
    await expect(
      validarEnvioItemFilaB2B(makeMockDb(), makeItem({ campaign_id: null })),
    ).rejects.toThrow("dados_de_envio_incompletos");
  });

  it("falha com dados_de_envio_incompletos quando conversation_id é nulo", async () => {
    await expect(
      validarEnvioItemFilaB2B(makeMockDb(), makeItem({ conversation_id: null })),
    ).rejects.toThrow("dados_de_envio_incompletos");
  });

  it("recusa envio quando campanha está paused", async () => {
    await expect(
      validarEnvioItemFilaB2B(makeMockDb({ campaignStatus: "paused" }), makeItem()),
    ).rejects.toThrow("campanha_pausada_ou_dados_indisponiveis");
  });

  it("recusa envio quando contato está bloqueado ou com opt-out", async () => {
    const blockedDb = makeMockDb({
      contact: {
        id: "contact-1",
        is_blocked: true,
        ai_opt_out: false,
        force_human: false,
        is_personal: false,
        tags: [],
        consent: {},
      },
    });
    await expect(validarEnvioItemFilaB2B(blockedDb, makeItem())).rejects.toThrow();
  });
});

describe("validarEnvioItemFilaB2B — follow-up (rewire)", () => {
  const followUp = (overrides: Partial<ReservedQueueItem> = {}) =>
    makeItem({ finalidade: "followup", ...overrides });

  it("aprova follow-up quando a abordagem saiu e não houve resposta", async () => {
    const db = makeMockDb({
      conversation: {
        status: "open",
        last_inbound_at: null,
        last_outbound_at: "2026-12-07T13:00:00Z",
        assigned_to_user_id: null,
        bot_silenced_until: null,
      },
    });
    await expect(validarEnvioItemFilaB2B(db, followUp())).resolves.toBeUndefined();
  });

  it("cancela follow-up quando o lead respondeu (followup_respondido)", async () => {
    const db = makeMockDb({
      conversation: {
        status: "open",
        last_inbound_at: "2026-12-08T10:00:00Z",
        last_outbound_at: "2026-12-07T13:00:00Z",
        assigned_to_user_id: null,
        bot_silenced_until: null,
      },
    });
    let erro: unknown;
    try {
      await validarEnvioItemFilaB2B(db, followUp());
    } catch (e) {
      erro = e;
    }
    expect(erro).toBeInstanceOf(ProspectingError);
    expect((erro as ProspectingError).message).toBe("followup_respondido");
    expect((erro as ProspectingError).status).toBe(409);
  });

  it("cancela follow-up de lead marcado perdido (followup_lead_perdido)", async () => {
    const db = makeMockDb({
      estadoDoLead: "lost",
      conversation: {
        status: "open",
        last_inbound_at: null,
        last_outbound_at: "2026-12-07T13:00:00Z",
        assigned_to_user_id: null,
        bot_silenced_until: null,
      },
    });
    await expect(validarEnvioItemFilaB2B(db, followUp())).rejects.toThrow("followup_lead_perdido");
    // A abordagem inicial não muda com a marca de perdido.
    await expect(
      validarEnvioItemFilaB2B(
        makeMockDb({ estadoDoLead: "lost" }),
        makeItem({ finalidade: "abordagem_inicial" }),
      ),
    ).resolves.toBeUndefined();
  });

  it("recusa follow-up sem abordagem anterior", async () => {
    await expect(validarEnvioItemFilaB2B(makeMockDb(), followUp())).rejects.toThrow(
      "conversa_nao_elegivel_para_followup",
    );
  });
});

describe("validarEnvioItemFilaB2B — filtro de tenant (blindagem Passo 4)", () => {
  it("aprova item quando o tenant dele é o tenant da campanha", async () => {
    const db = makeMockDb({ fonteFila: { fila_b2b_tenant_id: 2 } });
    await expect(validarEnvioItemFilaB2B(db, makeItem({ tenant_id: 2 }))).resolves.toBeUndefined();
  });

  it("falha com tenant_divergente quando o tenant do item diverge do tenant da campanha", async () => {
    const db = makeMockDb({ fonteFila: { fila_b2b_tenant_id: 2 } });
    let erro: unknown;
    try {
      await validarEnvioItemFilaB2B(db, makeItem({ tenant_id: 87 }));
    } catch (e) {
      erro = e;
    }
    expect(erro).toBeInstanceOf(ProspectingError);
    expect((erro as ProspectingError).message).toBe("tenant_divergente");
    expect((erro as ProspectingError).status).toBe(409);
    // Escopo CANDIDATO: um item alheio marca o ITEM, não pausa a campanha
    // inteira — o tick só pausa para escopo `campanha`.
    expect((erro as ProspectingError).escopo).toBe("candidato");
  });

  it("não barra quando nenhuma fonte de fila aponta para a campanha", async () => {
    const db = makeMockDb({ fonteFila: null });
    await expect(validarEnvioItemFilaB2B(db, makeItem({ tenant_id: 87 }))).resolves.toBeUndefined();
  });

  it("não barra quando a fonte da campanha não tem tenant de fila", async () => {
    const db = makeMockDb({ fonteFila: { fila_b2b_tenant_id: null } });
    await expect(validarEnvioItemFilaB2B(db, makeItem({ tenant_id: 87 }))).resolves.toBeUndefined();
  });

  it("casa tenant numérico com tenant em string: a comparação normaliza", async () => {
    const db = makeMockDb({ fonteFila: { fila_b2b_tenant_id: "2" } });
    await expect(validarEnvioItemFilaB2B(db, makeItem({ tenant_id: 2 }))).resolves.toBeUndefined();
  });

  it("sabotagem: o filtro existe no store e falha o item sem pausar a campanha", () => {
    const store = fs.readFileSync(path.join(process.cwd(), "lib/prospecting/fila-b2b-store.ts"), "utf8");
    expect(store).toContain('new ProspectingError("tenant_divergente", 409, "candidato")');
    expect(store).toContain('.eq("fila_b2b_campaign_id", item.campaign_id)');
    // Sessão morta antiga de outra conta não barra a reserva como número
    // compartilhado (tenant 6, 31/dez): só sessão viva conta.
    expect(store).toContain(
      "AND outra.status IN ('WORKING', 'STARTING', 'SCAN_QR_CODE')",
    );
  });
});
