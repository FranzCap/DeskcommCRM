import { describe, expect, it, vi } from "vitest";
import {
  aplicarConfigDoTenantAoPrompt,
  carregarCopiaDoTenant,
  carregarKnobsDaFila,
  converterDiasBloqueadosParaProspeccao,
  gatilhosUteisDeHandoffDoTenant,
  KNOBS_DA_FILA_PADRAO,
  lerFollowUpDiasDaCampanha,
  linhaDoHorarioDoTenant,
  montarBlocoConfiguracaoDoTenant,
  resolverJanelaDeResposta,
  semApresentacaoDaFraLib,
  schemaSyncFralib,
  type ConfigTenantFralib,
} from "./tenant-config-fralib";

/**
 * LIGAÇÃO ADMIN FRALIB → AGENTE → FILA (dez/2026).
 *
 * O que estes testes provam:
 * - o bloco "CONFIGURACAO DO TENANT" traz nome, objetivo, personalidade,
 *   conhecimento, regras, gatilhos e o horário SÓ como informação; o nome
 *   NÃO vive mais no bloco como "ignore o Franz" — o prompt base vira
 *   template (`aplicarConfigDoTenantAoPrompt` substitui o "Franz" fixo pelo
 *   `agent_name`) e o bloco só reforça o nome;
 * - a cópia só vale com a flag `ativo` ligada (migration 9524): cópia com
 *   flag desligada ou sem a coluna é nativo, como sem cópia;
 * - os gatilhos passam pelo MESMO filtro de palavras comuns da denylist no
 *   texto do bloco e na keyword: "para" nunca ganha força de handoff;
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
  it("nome customizado, objetivo, personalidade, conhecimento, regras, gatilhos e horário", () => {
    const bloco = montarBlocoConfiguracaoDoTenant(copiaRobb);
    expect(bloco).toContain("CONFIGURACAO DO TENANT");
    expect(bloco).toContain("Seu nome é Robb. Apresente-se só como Robb, sem nome de empresa depois do nome, e assine como Robb.");
    expect(bloco).not.toContain("Ignore o nome Franz");
    expect(bloco).toContain("Objetivo: Qualificar o lead e passar para o humano");
    expect(bloco).toContain("Personalidade: Direto, sem rodeio.");
    expect(bloco).toContain("Conhecimento próprio do tenant");
    expect(bloco).toContain("Nunca prometa prazo sem confirmar.");
    expect(bloco).toContain("quero falar com uma pessoa");
    expect(bloco).toContain("SOMAM-SE às guardas do CRM");
    expect(bloco).toContain("Horário de atendimento configurado pelo tenant: 9h–18h");
    expect(bloco).toContain("Dias sem atendimento: domingo");
    expect(bloco).toContain("Somente informação — não altera janelas de envio ou resposta.");
  });

  it("nome Franz não precisa de override — a linha é a mesma, sem 'ignore'", () => {
    const bloco = montarBlocoConfiguracaoDoTenant({
      tenantId: 2,
      agent: { agent_name: "Franz", base_mode: "custom" },
      origem: "sync_fralib",
    });
    expect(bloco).toContain("Seu nome é Franz. Apresente-se só como Franz, sem nome de empresa depois do nome, e assine como Franz.");
    expect(bloco).not.toContain("ignore o nome Franz");
  });

  it("nativo sem regra aprovada ou sem cópia = sem bloco (tudo como hoje)", () => {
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

  it("nativo COM regra aprovada = bloco com regras e nome (aprendizado e identidade sempre valem)", () => {
    const bloco = montarBlocoConfiguracaoDoTenant({
      tenantId: 81,
      agent: {
        agent_name: "Gabriel",
        base_mode: "native",
        personality: "Não entra no nativo.",
        custom_knowledge: "Também não entra.",
        learning_rules: ["[erro | nicho: academia] Nunca prometa prazo sem confirmar."],
        handoff_triggers: ["quero falar com uma pessoa"],
      },
      origem: "sync_fralib",
    });
    expect(bloco).toContain("Regras aprendidas e aprovadas pelo tenant:");
    expect(bloco).toContain("[erro | nicho: academia] Nunca prometa prazo sem confirmar.");
    expect(bloco).toContain("Seu nome é Gabriel");
    expect(bloco).not.toContain("Não entra no nativo.");
    expect(bloco).not.toContain("Também não entra.");
    expect(bloco).not.toContain("Passe a conversa para um humano");
  });

  it("sabotagem: gatilho com palavra comum some do texto do bloco", () => {
    const bloco = montarBlocoConfiguracaoDoTenant({
      tenantId: 89,
      agent: {
        agent_name: "Robb",
        base_mode: "custom",
        handoff_triggers: ["para", "pare", "cancelar", "quero falar com uma pessoa"],
      },
      origem: "sync_fralib",
    });
    expect(bloco).toContain("quero falar com uma pessoa");
    expect(bloco).not.toContain("quando o lead: para");
    expect(bloco).not.toContain("pare");
    expect(bloco).not.toContain("cancelar");
  });

  it("só gatilhos comuns = sem linha de handoff no bloco", () => {
    const bloco = montarBlocoConfiguracaoDoTenant({
      tenantId: 89,
      agent: {
        agent_name: "Robb",
        base_mode: "custom",
        handoff_triggers: ["para", "humano"],
      },
      origem: "sync_fralib",
    });
    expect(bloco).not.toContain("Passe a conversa para um humano");
  });
});

describe("gatilhosUteisDeHandoffDoTenant", () => {
  it("tira as comuns e mantém as específicas, com trim", () => {
    expect(
      gatilhosUteisDeHandoffDoTenant({
        tenantId: 89,
        agent: {
          base_mode: "custom",
          handoff_triggers: ["para", "  quero falar com uma pessoa  ", "humano", ""],
        },
        origem: "sync_fralib",
      }),
    ).toEqual(["quero falar com uma pessoa"]);
  });
  it("sem cópia = vazio", () => {
    expect(gatilhosUteisDeHandoffDoTenant(null)).toEqual([]);
  });
});

describe("linhaDoHorarioDoTenant", () => {
  it("janela + dias bloqueados em pt-BR, marcada como informação", () => {
    expect(
      linhaDoHorarioDoTenant({ start_hour: 9, end_hour: 18, blocked_days: [6] }),
    ).toContain("9h–18h");
    expect(
      linhaDoHorarioDoTenant({ start_hour: 9, end_hour: 18, blocked_days: [6] }),
    ).toContain("Dias sem atendimento: domingo");
  });
  it("sem schedule = null; sem janela nem dias = null", () => {
    expect(linhaDoHorarioDoTenant(undefined)).toBeNull();
    expect(linhaDoHorarioDoTenant({})).toBeNull();
  });
});

describe("aplicarConfigDoTenantAoPrompt — o prompt base vira template", () => {
  const base = "Você é o Franz, da FraLib (e somente Franz; responda sempre em português).";
  it("substitui o Franz fixo pelo agent_name e anexa o bloco", () => {
    const prompt = aplicarConfigDoTenantAoPrompt(base, copiaRobb);
    expect(prompt).toContain("Você é o Robb (e somente Robb;");
    expect(prompt).not.toContain("da FraLib");
    expect(prompt).not.toContain("Franz");
    expect(prompt).toContain("[CONFIGURACAO DO TENANT]");
    expect(prompt).toContain("Seu nome é Robb.");
  });
  it("idempotente: segunda aplicação não duplica nem re-substitui", () => {
    const uma = aplicarConfigDoTenantAoPrompt(base, copiaRobb);
    const duas = aplicarConfigDoTenantAoPrompt(uma, copiaRobb);
    expect(duas).toBe(uma);
    expect(duas.split("CONFIGURACAO DO TENANT")).toHaveLength(2);
  });
  it("sem cópia = só sai a apresentação da FraLib (regra do dono 14/dez)", () => {
    expect(aplicarConfigDoTenantAoPrompt(base, null)).toBe(
      "Você é o Franz (e somente Franz; responda sempre em português).",
    );
  });
  it("base_mode native com nome trocado: nome vale, resto não (caso JoZem 27/dez)", () => {
    const nativa: ConfigTenantFralib = {
      tenantId: 2,
      agent: { agent_name: "JoZem", base_mode: "native", personality: "engraçado" },
      origem: "sync_fralib",
    };
    const prompt = aplicarConfigDoTenantAoPrompt(base, nativa);
    expect(prompt).toContain("Você é o JoZem");
    expect(prompt).not.toContain("Franz");
    expect(prompt).toContain("Seu nome é JoZem.");
    expect(prompt).not.toContain("engraçado");
  });
  it("base_mode native sem troca de nome = byte-idêntico", () => {
    const nativa: ConfigTenantFralib = {
      tenantId: 2,
      agent: { agent_name: "Franz", base_mode: "native" },
      origem: "sync_fralib",
    };
    expect(aplicarConfigDoTenantAoPrompt(base, nativa)).toBe(
      "Você é o Franz (e somente Franz; responda sempre em português).",
    );
  });
  it("base_mode native COM regra aprovada = bloco das regras e nome do tenant", () => {
    const nativaComRegra: ConfigTenantFralib = {
      tenantId: 81,
      agent: {
        agent_name: "Gabriel",
        base_mode: "native",
        learning_rules: ["[acerto] Mensagem curta converte melhor."],
      },
      origem: "sync_fralib",
    };
    const prompt = aplicarConfigDoTenantAoPrompt(base, nativaComRegra);
    expect(prompt).toContain("Você é o Gabriel (e somente Gabriel;");
    expect(prompt).not.toContain("Franz");
    expect(prompt).not.toContain("da FraLib");
    expect(prompt).toContain("[CONFIGURACAO DO TENANT]");
    expect(prompt).toContain("- [acerto] Mensagem curta converte melhor.");
    expect(prompt).toContain("Seu nome é Gabriel");
  });
  it("agent_name Franz = sem substituição (o nome já é o da base)", () => {
    const franz: ConfigTenantFralib = {
      tenantId: 2,
      agent: { agent_name: "Franz", base_mode: "custom" },
      origem: "sync_fralib",
    };
    expect(aplicarConfigDoTenantAoPrompt(base, franz)).toContain("Você é o Franz (e somente Franz;");
  });
  it("prompt sem Franz: o nome chega só pelo bloco", () => {
    const semFranz = "Você é o SDR da FraLib.";
    const prompt = aplicarConfigDoTenantAoPrompt(semFranz, copiaRobb);
    expect(prompt).toContain("Você é o SDR da FraLib.");
    expect(prompt).toContain("Seu nome é Robb.");
  });
});

describe("semApresentacaoDaFraLib — regra do dono 14/dez", () => {
  it("tira a empresa depois do nome, respeitando o nome configurado", () => {
    expect(semApresentacaoDaFraLib("Aqui é o Franz da FraLib.")).toBe("Aqui é o Franz.");
    expect(semApresentacaoDaFraLib("Você é o Gabriel, da FraLib.")).toBe("Você é o Gabriel.");
    expect(semApresentacaoDaFraLib("Sou o Carlos Roberto aqui da FraLib.")).toBe(
      "Sou o Carlos Roberto.",
    );
    expect(semApresentacaoDaFraLib("Franz por aqui, da equipe da FraLib.")).toBe(
      "Franz por aqui.",
    );
  });
  it("não mexe no que não é apresentação", () => {
    expect(semApresentacaoDaFraLib("Você é o SDR da FraLib.")).toBe("Você é o SDR da FraLib.");
    expect(semApresentacaoDaFraLib("Seja bem-vindo à FraLib!")).toBe("Seja bem-vindo à FraLib!");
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
  it("devolve a cópia quando há fonte de fila + linha guardada COM a flag ligada", async () => {
    const pool = poolCom((sql) =>
      sql.includes("fralib_tenant_settings")
        ? [{ payload: { tenantId: 89, agent: { base_mode: "custom" } }, ativo: true }]
        : null,
    );
    const copia = await carregarCopiaDoTenant(pool, "org-1");
    expect(copia?.tenantId).toBe(89);
  });
  it("flag desligada sem nome trocado = null (nativo), mesmo com cópia guardada", async () => {
    const pool = poolCom((sql) =>
      sql.includes("fralib_tenant_settings")
        ? [{ payload: { tenantId: 89, agent: { base_mode: "custom" } }, ativo: false }]
        : null,
    );
    expect(await carregarCopiaDoTenant(pool, "org-1")).toBeNull();
  });
  it("flag desligada com nome trocado = cópia mínima só com o nome", async () => {
    const pool = poolCom((sql) =>
      sql.includes("fralib_tenant_settings")
        ? [
            {
              payload: {
                tenantId: 89,
                agent: { agent_name: "JoZem", base_mode: "custom", personality: "x" },
              },
              ativo: false,
            },
          ]
        : null,
    );
    const copia = await carregarCopiaDoTenant(pool, "org-1");
    expect(copia?.agent).toEqual({ agent_name: "JoZem", base_mode: "native" });
  });
  it("linha sem a coluna ativo (antes da 9524) = null — fail-closed", async () => {
    const pool = poolCom((sql) =>
      sql.includes("fralib_tenant_settings")
        ? [{ payload: { tenantId: 89, agent: { base_mode: "custom" } } }]
        : null,
    );
    expect(await carregarCopiaDoTenant(pool, "org-1")).toBeNull();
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
  it("isolamento por tenant: a cópia da org A nunca é lida pela org B", async () => {
    const pool = {
      query: vi.fn(async (_sql: string, params: unknown[]) => ({
        rows:
          params?.[0] === "org-A"
            ? [{ payload: { tenantId: 89, agent: { base_mode: "custom" } }, ativo: true }]
            : [],
      })),
    } as unknown as Parameters<typeof carregarCopiaDoTenant>[0];
    expect((await carregarCopiaDoTenant(pool, "org-A"))?.tenantId).toBe(89);
    expect(await carregarCopiaDoTenant(pool, "org-B")).toBeNull();
  });
  it("cópia inválida (sem tenantId) → null", async () => {
    const pool = poolCom((sql) =>
      sql.includes("fralib_tenant_settings") ? [{ payload: { foo: 1 }, ativo: true }] : null,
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
