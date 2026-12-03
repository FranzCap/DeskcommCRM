import { beforeEach, describe, expect, it, vi } from "vitest";
import { enfileirarItemFilaB2B, type EnqueueFilaB2BInput } from "./fila-b2b-store";

/**
 * Dedupe por (organização, lead, campanha) no enqueue — lição do I9
 * duplicado.
 *
 * A chave de idempotência mudou de formato entre a entrega original
 * (`fralib-real-…`) e o reenvio (`2:site_gerado:…`), e o
 * `ON CONFLICT (idempotency_key)` não viu que era o mesmo lead na mesma
 * campanha — dois itens, dois envios. O enqueue agora barra o segundo
 * quando já existe item ATIVO (pending/reserved) para o mesmo lead+campaign,
 * qualquer que seja o formato da chave. `failed` e `sent` não barram: um
 * item falho pode ser reenfileirado depois do conserto, e um enviado pode
 * ganhar outra abordagem — esses seguem dedupando só pela chave.
 *
 * O pool é um dublê: cada SQL devolve linhas fixas, e o teste observa
 * quantos INSERTs na fila aconteceram.
 */

const h = vi.hoisted(() => ({
  ativoExistente: false,
  insertsNaFila: 0,
  /** valores do último INSERT na fila (ordem das colunas do INSERT). */
  ultimoInsertFila: null as unknown[] | null,
}));

function fakePool(): unknown {
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    const s = String(sql);
    if (s === "BEGIN" || s === "COMMIT" || s === "ROLLBACK") return { rows: [] };
    if (s.includes("prospecting_legal_bases")) {
      return { rows: [{ id: "lb-1", revoked_at: null }] };
    }
    if (s.includes("SELECT id FROM public.prospecting_queue_items")) {
      return { rows: h.ativoExistente ? [{ id: "q-existente" }] : [] };
    }
    if (s.includes("INSERT INTO public.prospecting_queue_items")) {
      h.insertsNaFila += 1;
      h.ultimoInsertFila = values ?? null;
      return { rows: [{ id: "q-novo" }] };
    }
    if (s.includes("prospecting_queue_events")) return { rows: [] };
    throw new Error(`SQL não previsto no dublê: ${s.slice(0, 80)}`);
  });
  return { connect: async () => ({ query, release: () => {} }) };
}

function entrada(overrides: Partial<EnqueueFilaB2BInput> = {}): EnqueueFilaB2BInput {
  return {
    organizationId: "org-1",
    tenantId: 2,
    leadId: "lead-1",
    origin: "site_gerado",
    reference: "ref-1",
    requestId: "req-1",
    campaignId: "camp-1",
    channelSessionId: "chan-1",
    agentId: "agent-1",
    contactId: "contact-1",
    conversationId: "conv-1",
    siteUrl: "https://app.seunegociofralib.site/sites/2/demo/",
    ...overrides,
  };
}

beforeEach(() => {
  h.ativoExistente = false;
  h.insertsNaFila = 0;
  h.ultimoInsertFila = null;
});

describe("enfileirarItemFilaB2B — dedupe por (org, lead, campanha)", () => {
  it("cria o item quando não há ativo para o mesmo lead+campaign", async () => {
    const res = await enfileirarItemFilaB2B(fakePool() as never, entrada());
    expect(res).toMatchObject({ created: true, queueItemId: "q-novo", legalBasisId: "lb-1" });
    expect(h.insertsNaFila).toBe(1);
  });

  it("não duplica quando já há item ativo, mesmo com outra finalidade (outra chave)", async () => {
    h.ativoExistente = true;
    const res = await enfileirarItemFilaB2B(
      fakePool() as never,
      entrada({ finalidade: "followup" }),
    );
    expect(res).toMatchObject({
      created: false,
      queueItemId: null,
      legalBasisId: "lb-1",
      reason: "duplicate_lead_campaign_active",
    });
    expect(h.insertsNaFila, "o segundo enqueue chegou a inserir na fila").toBe(0);
  });

  it("sem campanha, o dedupe por lead+campaign não se aplica", async () => {
    h.ativoExistente = true;
    const res = await enfileirarItemFilaB2B(fakePool() as never, entrada({ campaignId: null }));
    expect(res.created).toBe(true);
    expect(h.insertsNaFila).toBe(1);
  });
});

describe("enfileirarItemFilaB2B — rewire: o agente sai da origem, não do chamador", () => {
  // Ordem das colunas do INSERT: org, tenant, lead, origin, finalidade,
  // priority, status, campaign, channel, agent_id, contact, conversation,
  // site_url, legal_basis, idempotency_key, next_send_at.
  const AGENT_ID = 9;
  const FINALIDADE = 4;
  const NEXT_SEND_AT = 15;

  it("hunter com agent_id do SDR no input grava o B2B (o chamador não manda)", async () => {
    const res = await enfileirarItemFilaB2B(
      fakePool() as never,
      entrada({ origin: "hunter_b2b", agentId: "22222222-2222-4222-2222-222222222222" }),
    );
    expect(res.created).toBe(true);
    expect(h.ultimoInsertFila?.[AGENT_ID]).toBe("b2b00000-0000-4000-a000-000000000001");
  });

  it("site sem agent_id grava o SDR", async () => {
    const res = await enfileirarItemFilaB2B(fakePool() as never, entrada({ agentId: null }));
    expect(res.created).toBe(true);
    expect(h.ultimoInsertFila?.[AGENT_ID]).toBe("22222222-2222-4222-2222-222222222222");
  });

  it("follow-up grava finalidade e next_send_at", async () => {
    const quando = new Date("2026-12-09T13:00:00Z");
    const res = await enfileirarItemFilaB2B(
      fakePool() as never,
      entrada({ finalidade: "followup", nextSendAt: quando }),
    );
    expect(res.created).toBe(true);
    expect(h.ultimoInsertFila?.[FINALIDADE]).toBe("followup");
    expect(h.ultimoInsertFila?.[NEXT_SEND_AT]).toBe(quando.toISOString());
  });
});
