import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import {
  PRIORIDADE_POR_ORIGEM,
  AGENTE_POR_ORIGEM,
  agentePorOrigem,
  DIAS_ENTRE_ABORDAGEM_E_FOLLOWUP,
  calcularFollowUpNaJanela,
  calcularProximoEnvioNaJanela,
  garantirMinutoESegundoDiferentes,
  gerarIdempotencyKey,
  janelaEnvioAbertaSaoPaulo,
  redigirTelefoneParaLog,
  sortearIntervaloMensagemSegundos,
  sortearPausaLoteSegundos,
  sortearTamanhoLote,
  validarOrigemParaTenant,
} from "./fila-b2b-regras";

// Dublês para a suíte de integração da rota
const mockAutorizaCron = vi.fn();
const mockResolveAuthDual = vi.fn();
const mockRequireSupportWrite = vi.fn(async (): Promise<Response | null> => null);
const mockTetoDeEscritaDoToken = vi.fn(
  async (_authz?: unknown, _recurso?: string, _reqId?: string): Promise<Response | null> => null,
);
const mockEnfileirarItemFilaB2B = vi.fn();
const mockAudit = vi.fn(async (_entry?: unknown) => {});

vi.mock("@/lib/impersonate/support", () => ({
  requireSupportWrite: () => mockRequireSupportWrite(),
}));

vi.mock("@/lib/auth/cron-auth", () => ({
  autorizaCron: (req: NextRequest) => mockAutorizaCron(req),
}));

vi.mock("@/lib/api/auth-dual", () => ({
  resolveAuthDual: (req: NextRequest, options: unknown) => mockResolveAuthDual(req, options),
  tetoDeEscritaDoToken: (authz: unknown, recurso: string, reqId: string) =>
    mockTetoDeEscritaDoToken(authz, recurso, reqId),
}));

vi.mock("@/lib/prospecting/fila-b2b-store", () => ({
  enfileirarItemFilaB2B: (pool: unknown, item: unknown) => mockEnfileirarItemFilaB2B(pool, item),
  revogarBaseLegalPorOptOut: vi.fn(async () => ({ revoked: true, cancelledItemsCount: 1 })),
}));

vi.mock("@/lib/audit", () => ({
  audit: (entry: unknown) => mockAudit(entry),
}));

vi.mock("@/lib/agent-engine/db/request-pool", () => ({
  getRequestPool: vi.fn(() => ({ query: vi.fn() })),
}));

import { POST } from "@/app/api/v1/prospecting/queue/ingest/route";

describe("Fila B2B unificada — regras de negócio, cadência, LGPD e sabotagem", () => {
  it("prioriza site_gerado (10) = contato_indicado (10) > hunter_b2b (5) — 3 origens", () => {
    expect(Object.keys(PRIORIDADE_POR_ORIGEM).sort()).toEqual([
      "contato_indicado",
      "hunter_b2b",
      "site_gerado",
    ]);
    expect(PRIORIDADE_POR_ORIGEM.site_gerado).toBe(10);
    expect(PRIORIDADE_POR_ORIGEM.contato_indicado).toBe(10);
    expect(PRIORIDADE_POR_ORIGEM.hunter_b2b).toBe(5);
    expect(PRIORIDADE_POR_ORIGEM.site_gerado).toBeGreaterThan(PRIORIDADE_POR_ORIGEM.hunter_b2b);
    expect(PRIORIDADE_POR_ORIGEM.contato_indicado).toBeGreaterThan(PRIORIDADE_POR_ORIGEM.hunter_b2b);
  });

  it("Tenant 2 aceita todas as origens; demais tenants aceitam site_gerado e contato_indicado, não hunter", () => {
    expect(validarOrigemParaTenant(2, "site_gerado")).toBe(true);
    expect(validarOrigemParaTenant(2, "hunter_b2b")).toBe(true);
    expect(validarOrigemParaTenant(2, "contato_indicado")).toBe(true);

    for (const tenant of [1, 3, 77, 84, 87]) {
      expect(validarOrigemParaTenant(tenant, "site_gerado")).toBe(true);
      expect(validarOrigemParaTenant(tenant, "hunter_b2b")).toBe(false);
      expect(validarOrigemParaTenant(tenant, "contato_indicado")).toBe(true);
    }
  });

  it("gera idempotency_key determinística evitando duplicidade", () => {
    const k1 = gerarIdempotencyKey(2, "site_gerado", "lead-123");
    const k2 = gerarIdempotencyKey(2, "site_gerado", "lead-123");
    const k3 = gerarIdempotencyKey(2, "hunter_b2b", "lead-123");
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
  });

  it("cadência: lote 1 = 3, lote 2+ = 2..3, jitter 180..240s em segundos, pausa 600..900s", () => {
    expect(sortearTamanhoLote(1)).toBe(3);
    expect(sortearTamanhoLote(2, () => 0)).toBe(2);
    expect(sortearTamanhoLote(2, () => 0.99)).toBe(3);

    const jMin = sortearIntervaloMensagemSegundos(() => 0);
    const jMid = sortearIntervaloMensagemSegundos(() => 0.37);
    const jMax = sortearIntervaloMensagemSegundos(() => 0.999);
    expect(jMin).toBeGreaterThan(180);
    expect(jMin).toBeLessThan(240);
    expect(jMax).toBeLessThan(240);
    expect(jMin % 60).not.toBe(0);
    expect(jMax % 60).not.toBe(0);
    expect(jMid % 60).not.toBe(0); // inclui segundos reais, não apenas minutos inteiros

    expect(sortearPausaLoteSegundos(() => 0)).toBeGreaterThan(600);
    expect(sortearPausaLoteSegundos(() => 0)).toBeLessThan(900);
    expect(sortearPausaLoteSegundos(() => 0.999)).toBeLessThan(900);
    expect(sortearPausaLoteSegundos(() => 0.999) % 60).not.toBe(0);

    const anterior = new Date("2026-11-28T13:21:36Z");
    const mesmoMinSeg = new Date("2026-11-28T13:21:36Z");
    const ajustado = garantirMinutoESegundoDiferentes(mesmoMinSeg, anterior, () => 0.42);
    expect(ajustado.getUTCMinutes()).not.toBe(anterior.getUTCMinutes());
    expect(ajustado.getUTCSeconds()).not.toBe(anterior.getUTCSeconds());
  });

  it("janela 08:00–19:00 America/Sao_Paulo seg–sáb e domingo suspenso", () => {
    // Sábado 2026-11-28 10:30 BRT = 13:30 UTC -> aberta
    expect(janelaEnvioAbertaSaoPaulo(new Date("2026-11-28T13:30:00Z"))).toBe(true);
    // Sábado 2026-11-28 19:05 BRT = 22:05 UTC -> fechada
    expect(janelaEnvioAbertaSaoPaulo(new Date("2026-11-28T22:05:00Z"))).toBe(false);
    // Domingo 2026-11-29 10:30 BRT = 13:30 UTC -> fechada (domingo suspenso)
    expect(janelaEnvioAbertaSaoPaulo(new Date("2026-11-29T13:30:00Z"))).toBe(false);

    // Agendamento fora da janela avança para dentro da janela
    const proximo = calcularProximoEnvioNaJanela(new Date("2026-11-28T22:05:00Z"), 200);
    expect(janelaEnvioAbertaSaoPaulo(proximo)).toBe(true);
  });

  it("redige telefone completo nos logs preservando apenas sufixo", () => {
    expect(redigirTelefoneParaLog("+5541999994165")).toBe("***4165");
    expect(redigirTelefoneParaLog(null)).toBe("***");
  });

  it("sabotagem: garante que store e migration preservam cercas críticas (SKIP LOCKED, external_id, RLS, optout)", () => {
    const store = fs.readFileSync(path.join(process.cwd(), "lib/prospecting/fila-b2b-store.ts"), "utf8");
    const migration = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261128153000_9514_fila_b2b_unificada.sql"),
      "utf8",
    );

    // Se qualquer uma dessas cercas for removida, este teste falha imediatamente
    expect(store).toContain("FOR UPDATE OF q SKIP LOCKED");
    expect(store).toContain("q.external_id IS NULL");
    expect(store).toContain("b.revoked_at IS NULL");
    expect(store).toContain("revogarBaseLegalPorOptOut");
    expect(migration).toContain("-- manifest:");
    expect(migration).toContain("ENABLE ROW LEVEL SECURITY");
    expect(migration).toContain("tenant_id = 2 OR origin = 'site_gerado'");
  });

  it("rewire: o store NÃO tem mais texto fixo de abordagem — a mensagem vem do agente", () => {
    const store = fs.readFileSync(path.join(process.cwd(), "lib/prospecting/fila-b2b-store.ts"), "utf8");
    // O defeito que o rewire corrige: a fila montava o texto sozinha. Estes
    // dois templates não podem voltar — a mensagem sai de gerarAbordagemDaFila.
    expect(store).not.toContain("segue o link exclusivo do seu site já publicado");
    expect(store).not.toContain("Olá! Sou da equipe ${marca.nome}.");
    expect(store).not.toContain("Gostaria de apresentar uma oportunidade exclusiva para sua empresa.");
    expect(store).toContain("gerarAbordagemDaFila");
    expect(store).toContain("abordagem.texto");
  });

  it("agente por origem: site e indicado vão para o SDR, hunter vai para o B2B, sem fallback", () => {
    expect(Object.keys(AGENTE_POR_ORIGEM).sort()).toEqual([
      "contato_indicado",
      "hunter_b2b",
      "site_gerado",
    ]);
    expect(AGENTE_POR_ORIGEM.site_gerado).toBe("22222222-2222-4222-2222-222222222222");
    expect(AGENTE_POR_ORIGEM.contato_indicado).toBe("22222222-2222-4222-2222-222222222222");
    expect(AGENTE_POR_ORIGEM.hunter_b2b).toBe("b2b00000-0000-4000-a000-000000000001");
    expect(agentePorOrigem("site_gerado")).toBe("22222222-2222-4222-2222-222222222222");
    expect(agentePorOrigem("contato_indicado")).toBe("22222222-2222-4222-2222-222222222222");
    expect(agentePorOrigem("hunter_b2b")).toBe("b2b00000-0000-4000-a000-000000000001");
    // Fail-closed: origem sem agente não cai no SDR por default.
    expect(agentePorOrigem("origem_que_nao_existe" as never)).toBeNull();
  });

  it("follow-up: 2 dias depois do envio, dentro da janela", () => {
    expect(DIAS_ENTRE_ABORDAGEM_E_FOLLOWUP).toBe(2);
    // Segunda 10h SP + 2 dias = quarta 10h SP (dentro da janela).
    const segunda = new Date("2026-12-07T13:00:00Z");
    expect(calcularFollowUpNaJanela(segunda).toISOString()).toBe("2026-12-09T13:00:00.000Z");
    // Sexta 10h SP + 2 dias = domingo 10h (fora da janela) → segunda 10h SP.
    const sexta = new Date("2026-12-04T13:00:00Z");
    expect(calcularFollowUpNaJanela(sexta).toISOString()).toBe("2026-12-07T13:00:00.000Z");
  });
});

describe("Rota de Ingestão POST /api/v1/prospecting/queue/ingest — integração, segurança e auditoria", () => {
  const ORG_A = "11111111-1111-4111-a111-111111111111";
  const ORG_B = "22222222-2222-4222-a222-222222222222";
  const ORG_C = "33333333-3333-4333-a333-333333333333";

  it("1. Bearer dsk_ resolve organizationId do token e ingere com sucesso", async () => {
    mockAutorizaCron.mockReturnValue(false);
    mockResolveAuthDual.mockResolvedValue({
      ok: true,
      organizationId: ORG_A,
      apiTokenId: "token-uuid-1",
      role: "agent",
      actor: { type: "user", id: "user-1" },
      via: "token",
    });
    mockEnfileirarItemFilaB2B.mockResolvedValue({ created: true });

    const req = new NextRequest("http://localhost/api/v1/prospecting/queue/ingest", {
      method: "POST",
      headers: { authorization: "Bearer dsk_valid_secret_123" },
      body: JSON.stringify({
        items: [
          {
            organizationId: ORG_A,
            tenantId: 2,
            leadId: "lead-100",
            origin: "hunter_b2b",
            reference: "search-1",
          },
        ],
      }),
    });

    const res = await POST(req);
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.data).toBeDefined();
    expect(json.data.created).toBe(1);
    expect(json.data.skipped).toBe(0);
    expect(mockResolveAuthDual).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ resource: "prospecting", role: "agent", scope: "mcp:write" }),
    );
  });

  it("1b. Sessão autenticada por cookie (via: 'session') é recusada com 403 (somente dsk_ ou cron)", async () => {
    mockAutorizaCron.mockReturnValue(false);
    mockResolveAuthDual.mockResolvedValue({
      ok: true,
      organizationId: ORG_A,
      actor: { type: "user", id: "user-1" },
      via: "session",
    });

    const req = new NextRequest("http://localhost/api/v1/prospecting/queue/ingest", {
      method: "POST",
      body: JSON.stringify({
        items: [
          {
            organizationId: ORG_A,
            tenantId: 2,
            leadId: "lead-100",
            origin: "hunter_b2b",
            reference: "search-1",
          },
        ],
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(403);
    const json = await res.json();
    expect(json.error.code).toBe("forbidden");
    expect(json.error.message).toContain("Ingestão permitida somente por token dsk_ ou cron interno.");
  });

  it("2. Cron secret exige cabeçalho x-organization-id confiável com UUID válido", async () => {
    mockAutorizaCron.mockReturnValue(true);

    // Sem cabeçalho
    const reqSemHeader = new NextRequest("http://localhost/api/v1/prospecting/queue/ingest", {
      method: "POST",
      headers: { authorization: "Bearer secret-cron" },
      body: JSON.stringify({
        items: [
          {
            organizationId: ORG_A,
            tenantId: 2,
            leadId: "lead-101",
            origin: "hunter_b2b",
            reference: "search-1",
          },
        ],
      }),
    });
    const resSemHeader = await POST(reqSemHeader);
    expect(resSemHeader.status).toBe(400);
    const jsonSem = await resSemHeader.json();
    expect(jsonSem.error.message).toContain("x-organization-id é obrigatório de fonte confiável");

    // Com cabeçalho inválido (não UUID)
    const reqInvalido = new NextRequest("http://localhost/api/v1/prospecting/queue/ingest", {
      method: "POST",
      headers: {
        authorization: "Bearer secret-cron",
        "x-organization-id": "org-nao-uuid",
      },
      body: JSON.stringify({
        items: [
          {
            organizationId: ORG_A,
            tenantId: 2,
            leadId: "lead-101",
            origin: "hunter_b2b",
            reference: "search-1",
          },
        ],
      }),
    });
    const resInvalido = await POST(reqInvalido);
    expect(resInvalido.status).toBe(400);
    const jsonInv = await resInvalido.json();
    expect(jsonInv.error.message).toContain("x-organization-id inválido");

    // Com cabeçalho UUID confiável
    mockEnfileirarItemFilaB2B.mockResolvedValue({ created: true });
    const reqValido = new NextRequest("http://localhost/api/v1/prospecting/queue/ingest", {
      method: "POST",
      headers: {
        authorization: "Bearer secret-cron",
        "x-organization-id": ORG_A,
      },
      body: JSON.stringify({
        items: [
          {
            organizationId: ORG_A,
            tenantId: 2,
            leadId: "lead-101",
            origin: "site_gerado",
            reference: "render-101",
          },
        ],
      }),
    });
    const resValido = await POST(reqValido);
    expect(resValido.status).toBe(200);
    const jsonVal = await resValido.json();
    expect(jsonVal.data.created).toBe(1);
  });

  it("3. organizationId divergente do token autenticado é sumariamente rejeitado", async () => {
    mockAutorizaCron.mockReturnValue(false);
    mockResolveAuthDual.mockResolvedValue({
      ok: true,
      organizationId: ORG_A,
      apiTokenId: "token-uuid-1",
      role: "agent",
    });

    const req = new NextRequest("http://localhost/api/v1/prospecting/queue/ingest", {
      method: "POST",
      headers: { authorization: "Bearer dsk_valid_secret" },
      body: JSON.stringify({
        items: [
          {
            organizationId: ORG_B, // DIVERGENTE DO TOKEN
            tenantId: 2,
            leadId: "lead-sabotado",
            origin: "site_gerado",
            reference: "ref-1",
          },
        ],
      }),
    });

    const res = await POST(req);
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.data.created).toBe(0);
    expect(json.data.skipped).toBe(1);
    expect(json.data.results[0].reason).toBe("organization_id_mismatch_with_auth");
    expect(json.data.results[0].created).toBe(false);
  });

  it("4. organizationId do body não pode prevalecer sobre a autorização", async () => {
    mockAutorizaCron.mockReturnValue(false);
    mockResolveAuthDual.mockResolvedValue({
      ok: true,
      organizationId: ORG_A,
      apiTokenId: "token-uuid-1",
    });

    const req = new NextRequest("http://localhost/api/v1/prospecting/queue/ingest", {
      method: "POST",
      headers: { authorization: "Bearer dsk_valid_secret" },
      body: JSON.stringify({
        items: [
          {
            organizationId: ORG_C,
            tenantId: 2,
            leadId: "lead-ataque",
            origin: "hunter_b2b",
            reference: "ref-1",
          },
        ],
      }),
    });

    const res = await POST(req);
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.data.created).toBe(0);
    expect(json.data.skipped).toBe(1);
    expect(mockEnfileirarItemFilaB2B).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ leadId: "lead-ataque" }),
    );
  });

  it("5. Duplicidade / Idempotência: reenvio da mesma chave é reportado sem criar duplicata", async () => {
    mockAutorizaCron.mockReturnValue(false);
    mockResolveAuthDual.mockResolvedValue({
      ok: true,
      organizationId: ORG_A,
      apiTokenId: "token-uuid-1",
    });
    mockEnfileirarItemFilaB2B.mockResolvedValue({
      created: false,
      reason: "idempotency_conflict_or_duplicate",
    });

    const req = new NextRequest("http://localhost/api/v1/prospecting/queue/ingest", {
      method: "POST",
      headers: { authorization: "Bearer dsk_valid_secret" },
      body: JSON.stringify({
        items: [
          {
            organizationId: ORG_A,
            tenantId: 2,
            leadId: "lead-duplicado",
            origin: "hunter_b2b",
            reference: "ref-1",
          },
        ],
      }),
    });

    const res = await POST(req);
    const json = await res.json();
    expect(json.data.created).toBe(0);
    expect(json.data.skipped).toBe(1);
    expect(json.data.results[0].created).toBe(false);
    expect(json.data.results[0].reason).toBe("idempotency_conflict_or_duplicate");
  });

  it("6. Origem removida: superadmin_pendente é rejeitada na validação com 400 (não existe mais)", async () => {
    mockAutorizaCron.mockReturnValue(false);
    mockResolveAuthDual.mockResolvedValue({
      ok: true,
      organizationId: ORG_A,
      apiTokenId: "token-uuid-1",
    });

    const req = new NextRequest("http://localhost/api/v1/prospecting/queue/ingest", {
      method: "POST",
      headers: { authorization: "Bearer dsk_valid_secret" },
      body: JSON.stringify({
        items: [
          {
            organizationId: ORG_A,
            tenantId: 2,
            leadId: "lead-pendente-removido",
            origin: "superadmin_pendente",
            reference: "superadmin-1",
          },
        ],
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error.code).toBe("validation_error");
    expect(mockEnfileirarItemFilaB2B).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ leadId: "lead-pendente-removido" }),
    );
  });

  it("7. request_id, api_audit_log e metadados de auditoria são devidamente emitidos", async () => {
    mockAutorizaCron.mockReturnValue(false);
    mockResolveAuthDual.mockResolvedValue({
      ok: true,
      organizationId: ORG_A,
      apiTokenId: "token-externo-99",
    });
    mockEnfileirarItemFilaB2B.mockResolvedValue({ created: true });
    mockAudit.mockClear();

    const req = new NextRequest("http://localhost/api/v1/prospecting/queue/ingest", {
      method: "POST",
      headers: { authorization: "Bearer dsk_valid_secret" },
      body: JSON.stringify({
        items: [
          {
            organizationId: ORG_A,
            tenantId: 2,
            leadId: "lead-audit-test",
            origin: "site_gerado",
            reference: "ref-audit-1",
          },
        ],
      }),
    });

    const res = await POST(req);
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.data).toBeDefined();
    const requestIdHeader = res.headers.get("x-request-id");
    expect(requestIdHeader).toBeDefined();
    expect(requestIdHeader).toBeTruthy();

    expect(mockAudit).toHaveBeenCalledTimes(1);
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "prospecting.changed",
        organizationId: ORG_A,
        actorApiTokenId: "token-externo-99",
        resourceType: "prospecting_queue_items",
        requestId: requestIdHeader,
        metadata: {
          origem_modo: "externo",
          created: 1,
          skipped: 0,
          total_solicitado: 1,
        },
      }),
    );
  });

  it("8. Cerca de suporte: bloqueia ingestão quando requireSupportWrite acusa modo readonly", async () => {
    mockRequireSupportWrite.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "support_readonly" }), { status: 403 }),
    );

    const req = new NextRequest("http://localhost/api/v1/prospecting/queue/ingest", {
      method: "POST",
      headers: { authorization: "Bearer dsk_valid" },
      body: JSON.stringify({ items: [] }),
    });

    const res = await POST(req);
    expect(res.status).toBe(403);
    const json = await res.json();
    expect(json.error).toBe("support_readonly");
  });

  it("9. Cerca de teto de escrita: bloqueia ingestão quando tetoDeEscritaDoToken devolve 429", async () => {
    mockAutorizaCron.mockReturnValue(false);
    mockResolveAuthDual.mockResolvedValueOnce({
      ok: true,
      via: "token",
      organizationId: ORG_A,
      apiTokenId: "token-uuid-1",
    });
    mockTetoDeEscritaDoToken.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "rate_limited" }), { status: 429 }),
    );

    const req = new NextRequest("http://localhost/api/v1/prospecting/queue/ingest", {
      method: "POST",
      headers: { authorization: "Bearer dsk_valid" },
      body: JSON.stringify({ items: [] }),
    });

    const res = await POST(req);
    expect(res.status).toBe(429);
    const json = await res.json();
    expect(json.error).toBe("rate_limited");
  });
});
