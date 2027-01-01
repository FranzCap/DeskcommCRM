import { describe, expect, it, vi } from "vitest";
import {
  ehStageCanonico,
  extrairFralibLeadId,
  mapearEventoParaStage,
  mapearPassoDoAgenteParaStage,
  notificarEventoDaPonte,
  notificarStageParaFralib,
  resolverVinculoFralib,
  SDR_STAGES_CANONICOS,
} from "./ponte-kanban-fralib";

/**
 * PONTE DESKCOMM → KANBAN DA FRALIB (dez/2026).
 *
 * O que estes testes provam:
 * - o dicionário canônico é exatamente o que o kanban reconhece (nada fora
 *   dele sai — stage inventado é recusado ANTES do HTTP), mais o
 *   `sem_whatsapp` do H2O (Parte 5), que a FraLib só aceita depois da PR do
 *   vocabulário no fralib-core — até lá, 422 best-effort;
 * - o mapeamento evento → stage: follow-up → f1, qualificado, negociação,
 *   won + convertido, opt-out → lost + descartado, handoff → handoff;
 * - a primeira resposta é julgada pelo MODELO com evidência: qualifying →
 *   intro, qualified → qualificado; "oi" (sem avanço de passo) não move
 *   nada; `lost` do lead_state NÃO move (perda exige motivo humano);
 * - o vínculo CRM → `leads.id` vem do `external_id` (`fralib_lead_<id>`)
 *   que a ingestão já carimba — sem vínculo, nada move (fail-closed);
 * - sem base/token a ponte está desligada; falha de rede ou HTTP não-2xx
 *   vira `{ ok: false }`, NUNCA exceção — a fila e a resposta não caem por
 *   causa da ponte.
 * Sabotagem: sem o código, o dicionário e o mapeamento não existem — estes
 * casos reprovam na base.
 */

describe("dicionário canônico de sdr_stage", () => {
  it("tem exatamente os 10 valores que o kanban reconhece + sem_whatsapp (H2O)", () => {
    expect([...SDR_STAGES_CANONICOS]).toEqual([
      "pendente_wpp",
      "hook",
      "intro",
      "f1",
      "f2",
      "qualificado",
      "handoff",
      "negotiation",
      "won",
      "lost",
      // H2O, Parte 5: sai desde já; a FraLib só o aceita depois da PR do
      // vocabulário no fralib-core — até lá, 422 best-effort.
      "sem_whatsapp",
    ]);
  });
  it("recusa stage fora do dicionário", () => {
    expect(ehStageCanonico("qualificados")).toBe(false);
    expect(ehStageCanonico("pendente")).toBe(false);
    expect(ehStageCanonico("optout")).toBe(false);
    expect(ehStageCanonico("qualificado")).toBe(true);
  });
});

describe("mapearPassoDoAgenteParaStage (julgamento do modelo, com evidência)", () => {
  it("qualifying → intro (engajamento inicial com evidência)", () => {
    expect(mapearPassoDoAgenteParaStage("qualifying")).toBe("intro");
  });
  it("qualified → qualificado; negotiating → negotiation; won → won", () => {
    expect(mapearPassoDoAgenteParaStage("qualified")).toBe("qualificado");
    expect(mapearPassoDoAgenteParaStage("negotiating")).toBe("negotiation");
    expect(mapearPassoDoAgenteParaStage("won")).toBe("won");
  });
  it("contacted/new não movem (o envio não muda o stage)", () => {
    expect(mapearPassoDoAgenteParaStage("contacted")).toBeNull();
    expect(mapearPassoDoAgenteParaStage("new")).toBeNull();
  });
  it("lost do lead_state NÃO move — perda exige motivo humano", () => {
    expect(mapearPassoDoAgenteParaStage("lost")).toBeNull();
  });
});

describe("mapearEventoParaStage", () => {
  it("follow-up enviado → f1", () => {
    expect(mapearEventoParaStage({ tipo: "followup_enviado" })).toEqual({ stage: "f1" });
    expect(
      mapearEventoParaStage({ tipo: "followup_enviado", nextSendAt: "2026-12-10T13:00:00.000Z" }),
    ).toEqual({
      stage: "f1",
      nextSendAt: "2026-12-10T13:00:00.000Z",
    });
  });
  it("won → won + status convertido", () => {
    expect(mapearEventoParaStage({ tipo: "avanço_do_lead_state", passo: "won" })).toEqual({
      stage: "won",
      status: "convertido",
    });
  });
  it("opt-out explícito → lost + descartado (vai para PERDIDOS)", () => {
    expect(mapearEventoParaStage({ tipo: "optout_explicito" })).toEqual({
      stage: "lost",
      status: "descartado",
    });
  });
  it("handoff → handoff; passo sem stage → null", () => {
    expect(mapearEventoParaStage({ tipo: "handoff" })).toEqual({ stage: "handoff" });
    expect(mapearEventoParaStage({ tipo: "avanço_do_lead_state", passo: "lost" })).toBeNull();
    expect(mapearEventoParaStage({ tipo: "avanço_do_lead_state", passo: "contacted" })).toBeNull();
  });
  it("número sem WhatsApp → lost + descartado (perdido definitivo)", () => {
    expect(mapearEventoParaStage({ tipo: "numero_sem_whatsapp" })).toEqual({
      stage: "lost",
      status: "descartado",
    });
  });
  it("sem telefone → lost + descartado (perdido definitivo)", () => {
    expect(mapearEventoParaStage({ tipo: "numero_sem_telefone" })).toEqual({
      stage: "lost",
      status: "descartado",
    });
  });
});

describe("extrairFralibLeadId (o vínculo da ingestão)", () => {
  it("fralib_lead_42 → 42", () => {
    expect(extrairFralibLeadId("fralib_lead_42")).toBe(42);
  });
  it("qualquer outra coisa → null", () => {
    expect(extrairFralibLeadId(null)).toBeNull();
    expect(extrairFralibLeadId("lead-42")).toBeNull();
    expect(extrairFralibLeadId("fralib_lead_abc")).toBeNull();
    expect(extrairFralibLeadId("fralib_lead_0")).toBeNull();
  });
});

function poolCom(rotear: (sql: string) => unknown[] | null) {
  return {
    query: vi.fn(async (sql: string) => {
      const rows = rotear(sql);
      if (rows === null) throw new Error(`SQL não previsto: ${String(sql).slice(0, 60)}`);
      return { rows };
    }),
  } as unknown as Parameters<typeof resolverVinculoFralib>[0];
}

describe("resolverVinculoFralib", () => {
  it("resolve tenant + lead pelo external_id do lead do CRM", async () => {
    const pool = poolCom((sql) => {
      if (sql.includes("fila_b2b_tenant_id")) return [{ fila_b2b_tenant_id: 2 }];
      if (sql.includes("FROM public.crm_leads") && sql.includes("id = $2"))
        return [{ external_id: "fralib_lead_42" }];
      return [];
    });
    expect(await resolverVinculoFralib(pool, "org-1", { crmLeadId: "lead-1" })).toEqual({
      tenantId: 2,
      fralibLeadId: 42,
    });
  });
  it("cai para a reference do item da fila quando o lead não tem external_id", async () => {
    const pool = poolCom((sql) => {
      if (sql.includes("fila_b2b_tenant_id")) return [{ fila_b2b_tenant_id: 89 }];
      if (sql.includes("prospecting_legal_bases")) return [{ reference: "fralib_lead_7" }];
      return [];
    });
    expect(await resolverVinculoFralib(pool, "org-1", { queueItemId: "q-1" })).toEqual({
      tenantId: 89,
      fralibLeadId: 7,
    });
  });
  it("sem vínculo → null (fail-closed, nada move)", async () => {
    const pool = poolCom((sql) => {
      if (sql.includes("fila_b2b_tenant_id")) return [{ fila_b2b_tenant_id: 2 }];
      return [];
    });
    expect(await resolverVinculoFralib(pool, "org-1", { crmLeadId: "lead-1" })).toBeNull();
  });
  it("sem tenant resolvido → null", async () => {
    const pool = poolCom(() => []);
    expect(await resolverVinculoFralib(pool, "org-1", { crmLeadId: "lead-1" })).toBeNull();
  });
});

describe("notificarStageParaFralib", () => {
  const deps = { baseUrl: "https://fralib.test", token: "t".repeat(32) };
  it("POST certo: URL, header do token e corpo", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200 }) as Response);
    const r = await notificarStageParaFralib(
      { tenantId: 2, fralibLeadId: 42, stage: "qualificado" },
      { ...deps, fetchImpl: fetchImpl as unknown as typeof fetch },
    );
    expect(r).toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://fralib.test/api/leads/42/sdr-stage");
    expect((init.headers as Record<string, string>)["X-Fralib-Sync-Token"]).toBe("t".repeat(32));
    expect(JSON.parse(String(init.body))).toEqual({ tenant_id: 2, sdr_stage: "qualificado" });
  });
  it("won leva status convertido; f1 leva next_send_at quando há", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200 }) as Response);
    await notificarStageParaFralib(
      { tenantId: 2, fralibLeadId: 42, stage: "won", status: "convertido" },
      { ...deps, fetchImpl: fetchImpl as unknown as typeof fetch },
    );
    expect(JSON.parse(String((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({
      tenant_id: 2,
      sdr_stage: "won",
      status: "convertido",
    });
  });
  it("sem base ou sem token → ponte desligada, sem HTTP", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200 }) as Response);
    expect(
      await notificarStageParaFralib(
        { tenantId: 2, fralibLeadId: 42, stage: "intro" },
        { baseUrl: "", token: "t".repeat(32), fetchImpl: fetchImpl as unknown as typeof fetch },
      ),
    ).toEqual({ ok: false, motivo: "ponte_desligada" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it("stage fora do dicionário → recusado antes do HTTP", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200 }) as Response);
    expect(
      await notificarStageParaFralib(
        // @ts-expect-error stage inventado, de propósito
        { tenantId: 2, fralibLeadId: 42, stage: "qualificados" },
        { ...deps, fetchImpl: fetchImpl as unknown as typeof fetch },
      ),
    ).toEqual({ ok: false, motivo: "stage_invalido" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it("HTTP não-2xx e falha de rede → { ok: false }, nunca exceção", async () => {
    const fetch500 = vi.fn(async () => ({ ok: false, status: 500 }) as Response);
    expect(
      await notificarStageParaFralib(
        { tenantId: 2, fralibLeadId: 42, stage: "intro" },
        { ...deps, fetchImpl: fetch500 as unknown as typeof fetch },
      ),
    ).toEqual({ ok: false, motivo: "falha_http" });
    const fetchQuebra = vi.fn(async () => {
      throw new Error("rede fora");
    });
    await expect(
      notificarStageParaFralib(
        { tenantId: 2, fralibLeadId: 42, stage: "intro" },
        { ...deps, fetchImpl: fetchQuebra as unknown as typeof fetch },
      ),
    ).resolves.toEqual({ ok: false, motivo: "erro" });
  });
});

describe("notificarEventoDaPonte", () => {
  it("evento sem stage (ex.: contacted) → sem_stage, sem HTTP", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200 }) as Response);
    const pool = poolCom(() => []);
    const r = await notificarEventoDaPonte(
      pool,
      "org-1",
      { crmLeadId: "lead-1" },
      {
        tipo: "avanço_do_lead_state",
        passo: "contacted",
      },
    );
    expect(r).toEqual({ ok: false, motivo: "sem_stage" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("numero_sem_whatsapp → POST lost+descartado com o vínculo", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200 }) as Response);
    const pool = poolCom((sql) => {
      if (sql.includes("fila_b2b_tenant_id")) return [{ fila_b2b_tenant_id: 2 }];
      if (sql.includes("FROM public.crm_leads") && sql.includes("id = $2"))
        return [{ external_id: "fralib_lead_42" }];
      return [];
    });
    const r = await notificarEventoDaPonte(
      pool,
      "org-1",
      { crmLeadId: "lead-1", queueItemId: "q-1" },
      { tipo: "numero_sem_whatsapp" },
      {
        baseUrl: "https://fralib.test",
        token: "t".repeat(32),
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    );
    expect(r).toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://fralib.test/api/leads/42/sdr-stage");
    expect(JSON.parse(String(init.body))).toEqual({
      tenant_id: 2,
      sdr_stage: "lost",
      status: "descartado",
    });
  });

  it("422 da FraLib (vocabulário ainda sem sem_whatsapp) → falha_http, nunca exceção", async () => {
    const fetch422 = vi.fn(async () => ({ ok: false, status: 422 }) as Response);
    const pool = poolCom((sql) => {
      if (sql.includes("fila_b2b_tenant_id")) return [{ fila_b2b_tenant_id: 2 }];
      if (sql.includes("FROM public.crm_leads") && sql.includes("id = $2"))
        return [{ external_id: "fralib_lead_42" }];
      return [];
    });
    const r = await notificarEventoDaPonte(
      pool,
      "org-1",
      { crmLeadId: "lead-1", queueItemId: "q-1" },
      { tipo: "numero_sem_whatsapp" },
      {
        baseUrl: "https://fralib.test",
        token: "t".repeat(32),
        fetchImpl: fetch422 as unknown as typeof fetch,
      },
    );
    expect(r).toEqual({ ok: false, motivo: "falha_http" });
  });
});
