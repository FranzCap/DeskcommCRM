import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Blindagem Passo 2 — a trava de tenant NA PORTA do webhook de captação.
 *
 * A fonte que TEM fila B2B configurada só aceita o tenant dela. Até aqui o
 * `tenant_id` do payload nunca era olhado: o lote das 11:38 veio todo
 * carimbado "2", inclusive leads de 77/78/84/87, e tudo caiu na org 92049684.
 * Agora o evento divergente morre aqui com 409 `tenant_divergente`, sem lead
 * criado, com o motivo na tela "Leads recebidos" e na auditoria — e a
 * chegada continua registrada em `webhook_events_log`, porque quem depura a
 * fonte precisa ver que a batida CHEGOU e por que morreu.
 *
 * O controle (tenant igual) mostra que o portão abre quando deve: sem ele,
 * um 409 em tudo também passaria nos outros casos. E a fonte SEM fila não é
 * afetada: ela não tem tenant de fila para conferir (Meta Ads, por exemplo).
 */

const h = vi.hoisted(() => ({
  fonte: null as Record<string, unknown> | null,
  inseridos: [] as string[],
  audit: vi.fn(async () => undefined),
  registrar: vi.fn(async () => undefined),
  criarLead: vi.fn(),
}));

const FONTE_COM_FILA = {
  id: "fonte-fila",
  name: "FraLib site_ready",
  organization_id: "org-1",
  secret_encrypted: null,
  default_pipeline_id: "pipe-1",
  default_stage_id: "stage-1",
  field_map: {},
  redirect_to: null,
  is_active: true,
  fila_b2b_tenant_id: 2,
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

/** Cadeia do PostgREST que aceita qualquer método e resolve vazio — só a fonte é lida de verdade. */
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
vi.mock("@/lib/webhooks/secrets", () => ({ decryptWebhookSecret: async () => null }));
vi.mock("@/lib/audit", () => ({ audit: h.audit }));
vi.mock("@/lib/webhooks/captacao", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  registrarCaptacao: h.registrar,
}));
vi.mock("@/app/api/v1/leads/_handler", () => ({ createLeadHandler: h.criarLead }));
vi.mock("@/lib/dev/kick-local-pipeline", () => ({ kickLocalPipeline: async () => undefined }));

import { POST } from "@/app/api/v1/webhooks/in/[token]/route";

const TOKEN = "token-da-fonte-0002";

function corpo(tenantId: unknown): string {
  const base: Record<string, unknown> = { nome: "Ana", telefone: "5511999999999" };
  if (tenantId !== undefined) base.tenant_id = tenantId;
  return JSON.stringify(base);
}

async function enviar(body: string): Promise<Response | Error> {
  const req = new NextRequest(`http://localhost/api/v1/webhooks/in/${TOKEN}`, {
    method: "POST",
    body,
    headers: { "content-type": "application/json" },
  });
  return POST(req, { params: Promise.resolve({ token: TOKEN }) }).catch((e: Error) => e);
}

beforeEach(() => {
  h.fonte = { ...FONTE_COM_FILA };
  h.inseridos.length = 0;
  h.audit.mockClear();
  h.registrar.mockClear();
  h.criarLead.mockReset().mockResolvedValue({ id: "lead-1" });
});

describe("trava de tenant na porta (fonte com fila)", () => {
  it("tenant igual (número) passa do portão e cria o lead", async () => {
    const res = await enviar(corpo(2));
    expect(h.criarLead, "lead não foi criado com tenant igual").toHaveBeenCalledTimes(1);
    expect(res).toBeInstanceOf(Response);
    expect((res as Response).status).toBe(200);
    expect(await (res as Response).json()).toMatchObject({ data: { lead_id: "lead-1" } });
    expect(h.registrar).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ outcome: "recusado", rejectReason: "tenant_divergente" }),
    );
  });

  it('tenant igual (string) passa do portão: o payload pode mandar "2"', async () => {
    const res = await enviar(corpo("2"));
    expect(
      h.criarLead,
      'tenant "2" (string) foi recusado embora seja o mesmo',
    ).toHaveBeenCalledTimes(1);
    expect(res).toBeInstanceOf(Response);
    expect((res as Response).status).toBe(200);
  });

  for (const [caso, tenantId] of [
    ["tenant divergente (número)", 87],
    ["tenant divergente (string)", "87"],
    ["tenant ausente", undefined],
  ] as const) {
    it(`recusa ${caso}: 409 tenant_divergente, nenhum lead, motivo na tela e na auditoria`, async () => {
      const res = await enviar(corpo(tenantId));

      expect(h.criarLead, "lead criado com tenant divergente").not.toHaveBeenCalled();
      expect(h.inseridos, "a chegada nem foi registrada").toContain("webhook_events_log");
      expect(res).toBeInstanceOf(Response);
      expect((res as Response).status).toBe(409);
      const json = (await (res as Response).json()) as { error: { code: string } };
      expect(json.error.code).toBe("tenant_divergente");
      expect(h.registrar).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ outcome: "recusado", rejectReason: "tenant_divergente" }),
      );
      expect(h.audit).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "webhook.inbound_tenant_divergente",
          metadata: { reason: "tenant_divergente" },
        }),
      );
    });
  }
});

describe("fonte sem fila não é afetada pela trava", () => {
  it("tenant 87 passa quando a fonte não tem fila_b2b_tenant_id", async () => {
    h.fonte = { ...FONTE_SEM_FILA };
    const res = await enviar(corpo(87));
    expect(h.criarLead, "fonte sem fila foi travada").toHaveBeenCalledTimes(1);
    expect(res).toBeInstanceOf(Response);
    expect((res as Response).status).toBe(200);
  });
});
