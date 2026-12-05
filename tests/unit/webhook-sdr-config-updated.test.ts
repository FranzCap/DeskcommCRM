import { createHmac } from "node:crypto";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * EVENTO SDR_CONFIG_UPDATED NO WEBHOOK DE ENTRADA (parte A).
 *
 * O que estes testes provam:
 * - com HMAC válida e tenant igual ao da fonte, o evento guarda a cópia por
 *   tenant (upsert em `fralib_tenant_settings`) e responde 200 — sem criar
 *   lead (o evento não cai no fluxo de captação);
 * - HMAC inválida ou ausente (fonte COM segredo) → 401 `invalid_signature`
 *   e NADA é gravado (prova 6: nem a cópia, nem lead);
 * - tenant divergente → 409 `tenant_divergente` (a trava que já existe);
 * - fonte sem fila → 409 `tenant_sem_org` (tenant sem org conhecida é
 *   rejeitado, nunca adivinhado);
 * - payload inválido → 422 e nada gravado.
 *
 * A fonte SEM segredo aceita sem assinatura — regra HERDADA da captação
 * (a fonte que tem segredo exige assinatura; sem segredo não há o que
 * conferir). A fonte da FraLib TEM segredo; sem ele, o evento não deve ser
 * enviado por ela.
 */

const SEGREDO = "segredo-fonte-teste-1234567890";

const h = vi.hoisted(() => ({
  fonte: null as Record<string, unknown> | null,
  // O valor é literal aqui (não `SEGREDO`): `vi.hoisted` roda antes das
  // declarações do módulo e referenciar a const daria TDZ.
  segredo: "segredo-fonte-teste-1234567890" as string | null,
  inseridos: [] as string[],
  upserts: [] as Array<{ tabela: string; linha: Record<string, unknown>; opts: unknown }>,
  audit: vi.fn(async () => undefined),
  registrar: vi.fn(async () => undefined),
  criarLead: vi.fn(),
}));

const FONTE_COM_FILA = {
  id: "fonte-fralib",
  name: "FraLib Engine - Site Generation Handoff",
  organization_id: "org-1",
  secret_encrypted: "enc:segredo-da-fonte",
  default_pipeline_id: "pipe-1",
  default_stage_id: "stage-1",
  field_map: {},
  form_fields: [],
  redirect_to: null,
  is_active: true,
  authorize_ai_on_capture: false,
  update_existing_lead_on_capture: false,
  reuse_open_lead_on_capture: false,
  fila_b2b_tenant_id: 89,
  fila_b2b_campaign_id: "camp-1",
  fila_b2b_channel_session_id: "chan-1",
  fila_b2b_agent_id: "agent-1",
};

const FONTE_SEM_FILA = {
  ...FONTE_COM_FILA,
  id: "fonte-meta",
  name: "Meta Ads",
  fila_b2b_tenant_id: null,
  fila_b2b_campaign_id: null,
  fila_b2b_channel_session_id: null,
  fila_b2b_agent_id: null,
};

/** Cadeia do PostgREST que aceita qualquer método e resolve vazio — só a fonte é lida de verdade; o upsert é capturado. */
function cadeia(tabela: string): unknown {
  const resultado = { data: tabela === "webhook_sources" ? h.fonte : null, error: null };
  const proxy: unknown = new Proxy(() => undefined, {
    get(_alvo, prop) {
      if (prop === "then") return (ok: (v: unknown) => unknown) => ok(resultado);
      if (prop === "insert") {
        return () => {
          h.inseridos.push(tabela);
          return proxy;
        };
      }
      if (prop === "upsert") {
        return (linha: Record<string, unknown>, opts: unknown) => {
          h.upserts.push({ tabela, linha, opts });
          return proxy;
        };
      }
      return () => proxy;
    },
  });
  return proxy;
}

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (t: string) => cadeia(t),
    rpc: async () => ({ data: null, error: null }),
  }),
}));
vi.mock("@/lib/ai/dispatcher/rate-limit", () => ({
  checkRateLimit: async () => ({ allowed: true }),
}));
vi.mock("@/lib/webhooks/secrets", () => ({ decryptWebhookSecret: async () => h.segredo }));
vi.mock("@/lib/audit", () => ({ audit: h.audit }));
vi.mock("@/lib/webhooks/captacao", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  registrarCaptacao: h.registrar,
}));
vi.mock("@/app/api/v1/leads/_handler", () => ({ createLeadHandler: h.criarLead }));
vi.mock("@/lib/dev/kick-local-pipeline", () => ({ kickLocalPipeline: async () => undefined }));

import { POST } from "@/app/api/v1/webhooks/in/[token]/route";

const TOKEN = "token-da-fonte-0089";

function corpoEvento(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    event: "sdr_config_updated",
    tenant_id: 89,
    settings: {
      agent: { agent_name: "Robb", base_mode: "custom", personality: "Direto, sem rodeio." },
      schedule: { start_hour: 9, end_hour: 18, blocked_days: [6] },
    },
    updated_at: "2026-12-04T22:00:00Z",
    ...overrides,
  });
}

function assinatura(body: string): string {
  return createHmac("sha256", SEGREDO).update(body).digest("hex");
}

async function enviar(body: string, sig: string | null): Promise<Response | Error> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (sig !== null) headers["x-deskcomm-signature"] = sig;
  const req = new NextRequest(`http://localhost/api/v1/webhooks/in/${TOKEN}`, {
    method: "POST",
    body,
    headers,
  });
  return POST(req, { params: Promise.resolve({ token: TOKEN }) }).catch((e: Error) => e);
}

beforeEach(() => {
  h.fonte = { ...FONTE_COM_FILA };
  h.segredo = SEGREDO;
  h.inseridos.length = 0;
  h.upserts.length = 0;
  h.audit.mockClear();
  h.registrar.mockClear();
  h.criarLead.mockReset().mockResolvedValue({ id: "lead-1" });
});

describe("sdr_config_updated com HMAC válida", () => {
  it("guarda a cópia por tenant e responde 200 — sem criar lead", async () => {
    const body = corpoEvento();
    const res = await enviar(body, assinatura(body));
    expect(res).toBeInstanceOf(Response);
    expect((res as Response).status).toBe(200);
    const json = (await (res as Response).json()) as { data: Record<string, unknown> };
    expect(json.data).toMatchObject({ recebido: "sdr_config_updated", tenant_id: 89 });
    expect(h.criarLead, "evento criou lead").not.toHaveBeenCalled();
    expect(h.upserts).toHaveLength(1);
    const upsert = h.upserts[0] as { tabela: string; linha: Record<string, unknown> };
    expect(upsert.tabela).toBe("fralib_tenant_settings");
    expect(upsert.linha.tenant_id).toBe(89);
    expect(upsert.linha.organization_id).toBe("org-1");
    expect(upsert.linha.origem).toBe("webhook_sdr_config");
    expect("ativo" in upsert.linha, "evento escreveu a flag").toBe(false);
    const payload = upsert.linha.payload as Record<string, unknown>;
    expect((payload.agent as Record<string, unknown>).agent_name).toBe("Robb");
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "fralib.tenant_settings_webhook" }),
    );
  });
});

describe("sdr_config_updated sem HMAC válida → 401, nada gravado", () => {
  it("assinatura errada: 401 invalid_signature, sem upsert e sem lead", async () => {
    const body = corpoEvento();
    const res = await enviar(body, "deadbeef");
    expect(res).toBeInstanceOf(Response);
    expect((res as Response).status).toBe(401);
    const json = (await (res as Response).json()) as { error: { code: string } };
    expect(json.error.code).toBe("unauthenticated");
    expect(h.upserts, "cópia gravada com HMAC inválida").toHaveLength(0);
    expect(h.criarLead).not.toHaveBeenCalled();
  });

  it("assinatura ausente (fonte com segredo): 401, sem upsert", async () => {
    const body = corpoEvento();
    const res = await enviar(body, null);
    expect(res).toBeInstanceOf(Response);
    expect((res as Response).status).toBe(401);
    expect(h.upserts).toHaveLength(0);
  });

  it("segredo indecifrável: 401, sem upsert", async () => {
    h.segredo = null;
    const body = corpoEvento();
    const res = await enviar(body, assinatura(body));
    expect(res).toBeInstanceOf(Response);
    expect((res as Response).status).toBe(401);
    expect(h.upserts).toHaveLength(0);
  });
});

describe("sdr_config_updated recusado na porta", () => {
  it("tenant divergente: 409 tenant_divergente, sem upsert", async () => {
    const body = corpoEvento({ tenant_id: 87 });
    const res = await enviar(body, assinatura(body));
    expect(res).toBeInstanceOf(Response);
    expect((res as Response).status).toBe(409);
    const json = (await (res as Response).json()) as { error: { code: string } };
    expect(json.error.code).toBe("tenant_divergente");
    expect(h.upserts).toHaveLength(0);
  });

  it("fonte sem fila: 409 tenant_sem_org — tenant sem org conhecida nunca é adivinhado", async () => {
    h.fonte = { ...FONTE_SEM_FILA };
    const body = corpoEvento();
    const res = await enviar(body, assinatura(body));
    expect(res).toBeInstanceOf(Response);
    expect((res as Response).status).toBe(409);
    const json = (await (res as Response).json()) as { error: { code: string } };
    expect(json.error.code).toBe("tenant_sem_org");
    expect(h.upserts).toHaveLength(0);
  });

  it("payload inválido (sem settings): 422, sem upsert", async () => {
    const body = JSON.stringify({ event: "sdr_config_updated", tenant_id: 89 });
    const res = await enviar(body, assinatura(body));
    expect(res).toBeInstanceOf(Response);
    expect((res as Response).status).toBe(422);
    expect(h.upserts).toHaveLength(0);
  });
});
