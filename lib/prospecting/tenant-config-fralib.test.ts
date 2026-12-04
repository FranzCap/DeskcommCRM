import { describe, expect, it, vi } from "vitest";
import {
  carregarCopiaDoTenant,
  carregarKnobsDaFila,
  converterDiasBloqueadosParaProspeccao,
  KNOBS_DA_FILA_PADRAO,
  lerFollowUpDiasDaCampanha,
  montarBlocoConfiguracaoDoTenant,
  resolverJanelaDeResposta,
  schemaSyncFralib,
  type ConfigTenantFralib,
} from "./tenant-config-fralib";

/**
 * LIGAÇÃO ADMIN FRALIB → AGENTE → FILA (dez/2026).
 *
 * O que estes testes provam:
 * - o bloco "CONFIGURACAO DO TENANT" diz "ignore o nome Franz" quando o nome
 *   do admin é outro (Robb), e some no modo nativo / sem cópia;
 * - o `response_mode` do seletor mapeia: always → 0–24h, same_as_outbound →
 *   janela de envio, never → segurar para humano, sem modo → nulo (nativo);
 * - dias bloqueados (Python seg=0..dom=6) viram dias de prospecção (JS
 *   dom=0..sáb=6), SÓ deles; `work_sunday` ("responder no domingo") não
 *   muda a prospecção — os dois controles são separados desde dez/2026;
 * - knobs da fila: linha em `channel_knobs` vence; sem linha ou coluna
 *   inválida valem os defaults de hoje (8–19h seg–sáb, 180–240s);
 * - follow-up em dias: knob da campanha, default 2.
 * Sabotagem: sem o código, `montarBloco` não existe e o tick leria as
 * constantes — estes casos reprovam na base.
 */

const copiaRobb: ConfigTenantFralib = {
  tenantId: 89,
  agent: {
    agent_name: "Robb",
    base_mode: "custom",
    response_mode: "same_as_outbound",
    objective: "qualify_only",
    personality: "Direto, sem rodeio.",
    custom_knowledge: "A FraLib vende sites prontos para empresas locais.",
    learning_rules: ["Nunca prometa prazo sem confirmar."],
    handoff_triggers: ["quero falar com uma pessoa"],
  },
  schedule: { start_hour: 9, end_hour: 18, blocked_days: [6], work_sunday: false },
  queue: {
    enabled: true,
    daily_limit: 10,
    followup_days: 3,
    throttle_seconds: 180,
    jitter_seconds: 140,
  },
  origem: "sync_fralib",
};

describe("montarBlocoConfiguracaoDoTenant", () => {
  it("nome customizado vence o Franz fixo do prompt base", () => {
    const bloco = montarBlocoConfiguracaoDoTenant(copiaRobb);
    expect(bloco).toContain("CONFIGURACAO DO TENANT");
    expect(bloco).toContain("Ignore o nome Franz do prompt base; seu nome é Robb");
    expect(bloco).toContain("Objetivo: Qualificar o lead e passar para o humano");
    expect(bloco).toContain("Personalidade: Direto, sem rodeio.");
    expect(bloco).toContain("Conhecimento próprio do tenant");
    expect(bloco).toContain("Nunca prometa prazo sem confirmar.");
    expect(bloco).toContain("quero falar com uma pessoa");
    expect(bloco).toContain("SOMAM-SE às guardas do CRM");
  });

  it("nome Franz não precisa da linha de override", () => {
    const bloco = montarBlocoConfiguracaoDoTenant({
      tenantId: 2,
      agent: { agent_name: "Franz", base_mode: "custom" },
      origem: "sync_fralib",
    });
    expect(bloco).toContain("Seu nome é Franz.");
    expect(bloco).not.toContain("ignore o nome Franz");
  });

  it("nativo ou sem cópia = sem bloco (tudo como hoje)", () => {
    expect(montarBlocoConfiguracaoDoTenant(null)).toBeNull();
    expect(
      montarBlocoConfiguracaoDoTenant({
        tenantId: 2,
        agent: { base_mode: "native" },
        origem: "sync_fralib",
      }),
    ).toBeNull();
    expect(montarBlocoConfiguracaoDoTenant({ tenantId: 90, origem: "sync_fralib" })).toBeNull();
  });
});

describe("resolverJanelaDeResposta (mapa opção → comportamento)", () => {
  const envio = { inicio: 8, fim: 19 };
  it("always → 0–24h, como hoje", () => {
    expect(resolverJanelaDeResposta("always", envio)).toEqual({
      segurarParaHumano: false,
      inicio: 0,
      fim: 24,
    });
  });
  it("same_as_outbound → resposta = janela de envio do tenant", () => {
    expect(resolverJanelaDeResposta("same_as_outbound", envio)).toEqual({
      segurarParaHumano: false,
      inicio: 8,
      fim: 19,
    });
    expect(resolverJanelaDeResposta("same_as_outbound", { inicio: 9, fim: 18 })).toEqual({
      segurarParaHumano: false,
      inicio: 9,
      fim: 18,
    });
  });
  it("never → segurar para humano", () => {
    expect(resolverJanelaDeResposta("never", envio)).toEqual({ segurarParaHumano: true });
    expect(resolverJanelaDeResposta("no_reply", envio)).toEqual({ segurarParaHumano: true });
  });
  it("sem modo (nativo / sem cópia) → null: vale o channel_knobs", () => {
    expect(resolverJanelaDeResposta(null, envio)).toBeNull();
    expect(resolverJanelaDeResposta(undefined, envio)).toBeNull();
  });
});

describe("converterDiasBloqueadosParaProspeccao", () => {
  it("[6] (domingo, Python) → seg–sáb", () => {
    expect(converterDiasBloqueadosParaProspeccao([6])).toEqual([1, 2, 3, 4, 5, 6]);
  });
  it("sem blocked_days → [6] (default do admin)", () => {
    expect(converterDiasBloqueadosParaProspeccao(undefined)).toEqual([1, 2, 3, 4, 5, 6]);
  });
  it("domingo bloqueado fica fora mesmo com work_sunday true (controles separados)", () => {
    // A prospecção vem SÓ de blocked_days: work_sunday (resposta) não a
    // toca. Antes, work_sunday true vencia o bloqueio e ligava o domingo
    // na prospecção.
    expect(converterDiasBloqueadosParaProspeccao([6])).toEqual([1, 2, 3, 4, 5, 6]);
  });
  it("domingo livre entra mesmo sem work_sunday", () => {
    expect(converterDiasBloqueadosParaProspeccao([])).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });
  it("sábado bloqueado (5, Python) → sem 6 (JS)", () => {
    expect(converterDiasBloqueadosParaProspeccao([5, 6])).toEqual([1, 2, 3, 4, 5]);
  });
});

describe("schemaSyncFralib", () => {
  it("aceita o payload canônico", () => {
    const r = schemaSyncFralib.safeParse({
      tenant_id: 89,
      agent: { agent_name: "Robb", base_mode: "custom", response_mode: "same_as_outbound" },
      schedule: { start_hour: 9, end_hour: 18, blocked_days: [6], work_sunday: false },
      queue: {
        enabled: true,
        daily_limit: 10,
        followup_days: 3,
        throttle_seconds: 180,
        jitter_seconds: 140,
      },
    });
    expect(r.success).toBe(true);
  });
  it("recusa fim <= início, modo desconhecido e tenant inválido", () => {
    expect(
      schemaSyncFralib.safeParse({ tenant_id: 89, schedule: { start_hour: 18, end_hour: 9 } })
        .success,
    ).toBe(false);
    expect(
      schemaSyncFralib.safeParse({ tenant_id: 89, agent: { response_mode: "sempre" } }).success,
    ).toBe(false);
    expect(schemaSyncFralib.safeParse({ tenant_id: 0 }).success).toBe(false);
    expect(schemaSyncFralib.safeParse({}).success).toBe(false);
  });
  it("aceita tenant_id como string numérica", () => {
    expect(schemaSyncFralib.safeParse({ tenant_id: "89" }).success).toBe(true);
  });
});

function poolCom(sqlParaRows: (sql: string) => unknown[] | null) {
  return {
    query: vi.fn(async (sql: string) => {
      const rows = sqlParaRows(sql);
      if (rows === null) throw new Error(`SQL não previsto: ${String(sql).slice(0, 60)}`);
      return { rows };
    }),
  } as unknown as Parameters<typeof carregarCopiaDoTenant>[0];
}

describe("carregarCopiaDoTenant", () => {
  it("devolve a cópia quando há fonte de fila + linha guardada", async () => {
    const pool = poolCom((sql) =>
      sql.includes("fralib_tenant_settings")
        ? [{ payload: { tenantId: 89, agent: { base_mode: "custom" } } }]
        : null,
    );
    const copia = await carregarCopiaDoTenant(pool, "org-1");
    expect(copia?.tenantId).toBe(89);
  });
  it("sem cópia → null (nativo), sem lançar", async () => {
    const pool = poolCom(() => []);
    expect(await carregarCopiaDoTenant(pool, "org-1")).toBeNull();
  });
  it("banco fora → null (nativo), sem lançar", async () => {
    const pool = {
      query: vi.fn(async () => {
        throw new Error("banco fora");
      }),
    } as unknown as Parameters<typeof carregarCopiaDoTenant>[0];
    expect(await carregarCopiaDoTenant(pool, "org-1")).toBeNull();
  });
  it("cópia inválida (sem tenantId) → null", async () => {
    const pool = poolCom((sql) =>
      sql.includes("fralib_tenant_settings") ? [{ payload: { foo: 1 } }] : null,
    );
    expect(await carregarCopiaDoTenant(pool, "org-1")).toBeNull();
  });
});

describe("carregarKnobsDaFila", () => {
  const linha = {
    window_start_hour: 9,
    window_end_hour: 18,
    prospeccao_dias: [1, 2, 3, 4, 5],
    allow_sunday: false,
    throttle_ms: 300000,
    jitter_max_ms: 60000,
  };
  it("linha do canal vence os defaults", async () => {
    const pool = poolCom(() => [linha]);
    expect(await carregarKnobsDaFila(pool, "org-1", "chan-1")).toEqual({
      windowStartHour: 9,
      windowEndHour: 18,
      prospeccaoDias: [1, 2, 3, 4, 5],
      allowSunday: false,
      throttleSeconds: 300,
      jitterSeconds: 60,
    });
  });
  it("sem linha → defaults de hoje (8–19h seg–sáb, 180–240s)", async () => {
    const pool = poolCom(() => []);
    expect(await carregarKnobsDaFila(pool, "org-1", "chan-1")).toEqual(KNOBS_DA_FILA_PADRAO);
  });
  it("sem canal → defaults, sem query", async () => {
    const query = vi.fn(async () => ({ rows: [] }));
    const pool = { query } as unknown as Parameters<typeof carregarKnobsDaFila>[0];
    expect(await carregarKnobsDaFila(pool, "org-1", null)).toEqual(KNOBS_DA_FILA_PADRAO);
    expect(query).not.toHaveBeenCalled();
  });
  it("coluna inválida (fim <= início) → defaults inteiros", async () => {
    const pool = poolCom(() => [{ ...linha, window_start_hour: 18, window_end_hour: 9 }]);
    expect(await carregarKnobsDaFila(pool, "org-1", "chan-1")).toEqual(KNOBS_DA_FILA_PADRAO);
  });
});

describe("lerFollowUpDiasDaCampanha", () => {
  it("lê o knob, default 2 sem ele", async () => {
    const pool3 = poolCom(() => [{ followup_days: "3" }]);
    expect(await lerFollowUpDiasDaCampanha(pool3, "org-1", "camp-1")).toBe(3);
    const poolVazio = poolCom(() => [{ followup_days: null }]);
    expect(await lerFollowUpDiasDaCampanha(poolVazio, "org-1", "camp-1")).toBe(2);
    expect(await lerFollowUpDiasDaCampanha(poolVazio, "org-1", null)).toBe(2);
  });
  it("fora de 1..30 → 2", async () => {
    const pool = poolCom(() => [{ followup_days: "99" }]);
    expect(await lerFollowUpDiasDaCampanha(pool, "org-1", "camp-1")).toBe(2);
  });
});
