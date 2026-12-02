import { describe, expect, it, vi } from "vitest";
import { validarEnvioItemFilaB2B, type ReservedQueueItem } from "./fila-b2b-store";

function makeItem(overrides: Partial<ReservedQueueItem> = {}): ReservedQueueItem {
  return {
    id: "item-1",
    organization_id: "org-1",
    tenant_id: 2,
    lead_id: "lead-1",
    origin: "site_gerado",
    priority: 1,
    campaign_id: "camp-1",
    channel_session_id: "chan-1",
    agent_id: "agent-1",
    contact_id: "contact-1",
    conversation_id: "conv-1",
    site_url: "https://app.seunegociofralib.site/sites/2/demo/",
    external_id: null,
    attempts: 1,
    ...overrides,
  };
}

function makeMockDb(opts: {
  campaignStatus?: string;
  contact?: Record<string, unknown> | null;
  conversation?: Record<string, unknown> | null;
  orgStatus?: string;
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
