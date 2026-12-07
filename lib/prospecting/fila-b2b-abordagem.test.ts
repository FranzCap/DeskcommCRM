import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  gerarAbordagemDaFila,
  lerDadosDoLeadParaAbordagem,
  validarTextoDaAbordagem,
} from "./fila-b2b-abordagem";

/**
 * A abordagem escrita pelo agente na hora do envio (rewire, 03/dez/2026).
 *
 * O que estes testes provam:
 * - o texto vem do modelo com o system_prompt da versão PUBLICADA do agente
 *   da origem (não de template fixo);
 * - o link NUNCA sai na mensagem (o site entra no brief só como contexto e
 *   qualquer URL que o modelo vazar é tirada na validação);
 * - modelo fora do ar = item sem texto, nunca texto fixo de fallback.
 */

const mocks = vi.hoisted(() => ({
  agentConfig: null as Record<string, unknown> | null,
  modelText: "Olá! Vi que a Energia Solar é referência em Campina Grande. Posso mostrar como o site novo ajuda a fechar mais orçamentos?",
  modelThrows: false as boolean | Error,
  contato: { name: "Energia Solar Ltda", display_name: "Energia Solar", city: "Campina Grande do Sul", state: "PR" },
  leadTitle: "Energia Solar Ltda",
  /** `custom_fields` do card do lead (null = sem campos). */
  leadCustomFields: null as Record<string, unknown> | null,
  /** `settings` do funil do lead (null = sem declaração de campos). */
  pipelineSettings: null as Record<string, unknown> | null,
  /** Valor de `custom_fields->>'socio_administrador'` do lead (null = sem sócio). */
  leadSocio: null as string | number | null,
  poolThrows: false,
  /** Cópia do tenant devolvida pela query de `fralib_tenant_settings` (null = sem cópia). */
  tenantCopy: null as Record<string, unknown> | null,
  /** Flag `ativo` da linha da cópia (migration 9524) — false = tenant desligado. */
  tenantAtivo: true,
}));

vi.mock("@/lib/agent-engine/agent/agent-config", () => ({
  loadPublishedAgentConfigById: vi.fn(async () => mocks.agentConfig),
}));

vi.mock("@/lib/agent-engine/edge/llm/run-model-call", () => ({
  llmEdgeConfigFromEnv: vi.fn(() => ({})),
  runModelCall: vi.fn(async () => {
    if (mocks.modelThrows) throw mocks.modelThrows;
    return { result: { text: mocks.modelText } };
  }),
}));

import { runModelCall } from "@/lib/agent-engine/edge/llm/run-model-call";

function fakePool(): unknown {
  return {
    query: vi.fn(async (sql: string) => {
      if (mocks.poolThrows) throw new Error("banco fora");
      if (String(sql).includes("FROM public.contacts")) return { rows: [mocks.contato] };
      if (String(sql).includes("FROM public.crm_leads"))
        return {
          rows: [
            {
              title: mocks.leadTitle,
              custom_fields: mocks.leadCustomFields,
              pipeline_settings: mocks.pipelineSettings,
              socio_administrador: mocks.leadSocio,
            },
          ],
        };
      if (String(sql).includes("fralib_tenant_settings"))
        return { rows: mocks.tenantCopy ? [{ payload: mocks.tenantCopy, ativo: mocks.tenantAtivo }] : [] };
      throw new Error(`SQL não previsto no dublê: ${String(sql).slice(0, 80)}`);
    }),
  };
}

const entradaBase = {
  organizationId: "org-1",
  agentId: "22222222-2222-4222-2222-222222222222",
  contactId: "contact-1",
  leadId: "lead-1",
  finalidade: "abordagem_inicial" as const,
  siteUrl: "https://app.seunegociofralib.site/sites/2/demo/",
  requestId: "req-1",
};

beforeEach(() => {
  mocks.agentConfig = {
    systemPrompt: "Você é o SDR da FraLib.",
    model: "auto/best-chat",
    provider: "openrouter",
    credentialId: "cred-1",
  };
  mocks.modelText =
    "Olá! Vi que a Energia Solar é referência em Campina Grande. Posso mostrar como o site novo ajuda a fechar mais orçamentos?";
  mocks.modelThrows = false;
  mocks.poolThrows = false;
  mocks.leadCustomFields = null;
  mocks.pipelineSettings = null;
  mocks.leadSocio = null;
  mocks.tenantCopy = null;
  mocks.tenantAtivo = true;
  vi.mocked(runModelCall).mockClear();
});

describe("validarTextoDaAbordagem", () => {
  const site = "https://app.seunegociofralib.site/sites/2/demo/";

  it("devolve o texto limpo quando não há nada proibido", () => {
    expect(validarTextoDaAbordagem("Olá, tudo bem?", site)).toBe("Olá, tudo bem?");
  });

  it("tira o site_url do meio do texto", () => {
    expect(validarTextoDaAbordagem(`Veja aqui ${site} que ficou ótimo`, site)).toBe(
      "Veja aqui que ficou ótimo",
    );
  });

  it("tira qualquer URL, mesmo uma que não seja o site do lead", () => {
    expect(
      validarTextoDaAbordagem("Fala comigo em https://wa.me/5541999999999 quando puder", site),
    ).toBe("Fala comigo em quando puder");
  });

  it("tira uma camada de aspas de embrulho", () => {
    expect(validarTextoDaAbordagem('"Olá, tudo bem?"', site)).toBe("Olá, tudo bem?");
  });

  it("devolve null quando só sobra o link (nada para enviar)", () => {
    expect(validarTextoDaAbordagem(site, site)).toBeNull();
    expect(validarTextoDaAbordagem("   ", site)).toBeNull();
  });

  it("corta texto acima de 1000 caracteres", () => {
    const longo = "a".repeat(1500);
    const cortado = validarTextoDaAbordagem(longo, site);
    expect(cortado?.length).toBe(1000);
  });
});

describe("lerDadosDoLeadParaAbordagem", () => {
  it("usa o nome escolhido do contato (resolvedor central) e traz cidade/estado", async () => {
    // O brief usa `nomeDoContato`: o nome ESCOLHIDO no CRM (`name`,
    // "Energia Solar Ltda") vence o nome do perfil do WhatsApp
    // (`display_name`, "Energia Solar") — a ordem é a do resolvedor central
    // (issue #906), não a da cadeia remontada à mão que a cerca proíbe.
    const dados = await lerDadosDoLeadParaAbordagem(fakePool() as never, "org-1", "contact-1", "lead-1");
    expect(dados).toEqual({
      nomeEmpresa: "Energia Solar Ltda",
      cidade: "Campina Grande do Sul",
      estado: "PR",
      camposDoNegocio: [],
      socioAdministrador: null,
    });
  });

  it("traz o sócio-administrador quando o lead tem o campo", async () => {
    mocks.leadSocio = "Gabriela Silva";
    const dados = await lerDadosDoLeadParaAbordagem(fakePool() as never, "org-1", "contact-1", "lead-1");
    expect(dados.socioAdministrador).toBe("Gabriela Silva");
  });

  it("sócio vazio ou só espaços vira null", async () => {
    mocks.leadSocio = "   ";
    const dados = await lerDadosDoLeadParaAbordagem(fakePool() as never, "org-1", "contact-1", "lead-1");
    expect(dados.socioAdministrador).toBeNull();
  });

  it("sócio não-string no custom_fields vira null (defensivo)", async () => {
    // Na query real o CASE com jsonb_typeof já barra o valor; aqui o dublê
    // entrega o número cru e o `typeof` no código não deixa derrubar a
    // leitura — o resto dos dados continua vindo.
    mocks.leadSocio = 123;
    const dados = await lerDadosDoLeadParaAbordagem(fakePool() as never, "org-1", "contact-1", "lead-1");
    expect(dados.socioAdministrador).toBeNull();
    expect(dados.nomeEmpresa).toBe("Energia Solar Ltda");
  });

  it("sem contato, usa o título do lead", async () => {
    const dados = await lerDadosDoLeadParaAbordagem(fakePool() as never, "org-1", null, "lead-1");
    expect(dados.nomeEmpresa).toBe("Energia Solar Ltda");
  });

  it("banco fora não derruba o envio: brief sem nome", async () => {
    mocks.poolThrows = true;
    const dados = await lerDadosDoLeadParaAbordagem(fakePool() as never, "org-1", "contact-1", "lead-1");
    expect(dados).toEqual({ nomeEmpresa: null, cidade: null, estado: null, camposDoNegocio: [], socioAdministrador: null });
  });

  it("lê concorrente e avaliação do custom_fields quando o funil liberou para a IA", async () => {
    mocks.leadCustomFields = {
      concorrente: "Igreen Energy – Rio Verde",
      avaliacao: "Joao Batista 5★",
    };
    mocks.pipelineSettings = {
      fields: [
        { key: "concorrente", label: "Concorrente", type: "text", ia_pode_ler: true },
        { key: "avaliacao", label: "Avaliação", type: "text", ia_pode_ler: true },
      ],
    };
    const dados = await lerDadosDoLeadParaAbordagem(fakePool() as never, "org-1", "contact-1", "lead-1");
    expect(dados.camposDoNegocio).toEqual([
      { label: "Concorrente", valor: "Igreen Energy – Rio Verde" },
      { label: "Avaliação", valor: "Joao Batista 5★" },
    ]);
  });

  it("não inclui campo sem ia_pode_ler nem chave que o funil não declara", async () => {
    mocks.leadCustomFields = {
      concorrente: "Igreen Energy – Rio Verde",
      observacao_interna: "não ligar antes das 10h",
      avaliacao: "Joao Batista 5★",
    };
    mocks.pipelineSettings = {
      fields: [
        { key: "concorrente", label: "Concorrente", type: "text" },
        { key: "observacao_interna", label: "Observação interna", type: "text", ia_pode_ler: true },
      ],
    };
    const dados = await lerDadosDoLeadParaAbordagem(fakePool() as never, "org-1", "contact-1", "lead-1");
    // `concorrente` declarado SEM a marca = desmarcado (#4669); `avaliacao`
    // nem declarada no funil = sem rótulo, fora. Só a observação interna,
    // marcada, entra — o valor do lead nunca vaza sem a marca do funil.
    expect(dados.camposDoNegocio).toEqual([
      { label: "Observação interna", valor: "não ligar antes das 10h" },
    ]);
  });

  it("sem campos no card, o brief segue como era antes", async () => {
    mocks.leadCustomFields = {};
    mocks.pipelineSettings = {
      fields: [{ key: "concorrente", label: "Concorrente", type: "text", ia_pode_ler: true }],
    };
    const dados = await lerDadosDoLeadParaAbordagem(fakePool() as never, "org-1", "contact-1", "lead-1");
    expect(dados.camposDoNegocio).toEqual([]);
  });
});

describe("gerarAbordagemDaFila", () => {
  it("escreve com o system_prompt publicado e o brief do lead", async () => {
    const res = await gerarAbordagemDaFila(fakePool() as never, entradaBase);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.texto).toContain("Energia Solar");
    const chamada = vi.mocked(runModelCall).mock.calls[0]?.[2] as unknown as Record<string, unknown>;
    expect(chamada.system).toContain("Você é o SDR da FraLib.");
    expect(chamada.system).toContain("NUNCA inclua link");
    expect(chamada.model).toBe("auto/best-chat");
    expect((chamada.llmOverride as Record<string, unknown>).provider).toBe("openrouter");
    expect(chamada.maxOutputTokens).toBe(300);
    const brief = (chamada.messages as { content: string }[])[0]?.content ?? "";
    expect(brief).toContain("Empresa: Energia Solar");
    expect(brief).toContain("Campina Grande do Sul/PR");
    expect(brief).toContain("Site (CONTEXTO SEU — NÃO ESCREVA O LINK NA MENSAGEM)");
  });

  it("follow-up: o brief traz a primeira mensagem para não repetir", async () => {
    const res = await gerarAbordagemDaFila(fakePool() as never, {
      ...entradaBase,
      finalidade: "followup",
      primeiraMensagem: "Olá! Seu site ficou pronto.",
    });
    expect(res.ok).toBe(true);
    const chamada = vi.mocked(runModelCall).mock.calls[0]?.[2] as unknown as Record<string, unknown>;
    const brief = (chamada.messages as { content: string }[])[0]?.content ?? "";
    expect(brief).toContain("SEGUNDA mensagem (follow-up)");
    expect(brief).toContain('Primeira mensagem enviada: "Olá! Seu site ficou pronto."');
  });

  it("River Green: o follow-up de segunda cita concorrente e review reais do card", async () => {
    // Card f1987203 + funil 56490001 do tenant 2, como a peça 4 deixou em
    // produção: os 2 campos no custom_fields e declarados com ia_pode_ler.
    mocks.leadCustomFields = {
      concorrente: "Igreen Energy – Rio Verde",
      avaliacao: "Joao Batista 5★",
    };
    mocks.pipelineSettings = {
      fields: [
        { key: "concorrente", label: "Concorrente", type: "text", ia_pode_ler: true },
        { key: "avaliacao", label: "Avaliação", type: "text", ia_pode_ler: true },
      ],
    };
    const res = await gerarAbordagemDaFila(fakePool() as never, {
      ...entradaBase,
      finalidade: "followup",
      diasDesdeAbordagem: 2,
      primeiraMensagem: "Olá! Seu site ficou pronto.",
    });
    expect(res.ok).toBe(true);
    const chamada = vi.mocked(runModelCall).mock.calls[0]?.[2] as unknown as Record<string, unknown>;
    const brief = (chamada.messages as { content: string }[])[0]?.content ?? "";
    expect(brief).toContain("Concorrente: Igreen Energy – Rio Verde");
    expect(brief).toContain("Avaliação: Joao Batista 5★");
    expect(brief).toContain("Use os dados do card acima");
  });

  it("follow-up sem campos liberados: o brief não cita concorrente nem avaliação", async () => {
    const res = await gerarAbordagemDaFila(fakePool() as never, {
      ...entradaBase,
      finalidade: "followup",
      primeiraMensagem: "Olá! Seu site ficou pronto.",
    });
    expect(res.ok).toBe(true);
    const chamada = vi.mocked(runModelCall).mock.calls[0]?.[2] as unknown as Record<string, unknown>;
    const brief = (chamada.messages as { content: string }[])[0]?.content ?? "";
    expect(brief).not.toContain("Concorrente:");
    expect(brief).not.toContain("Avaliação:");
  });

  it("17. contato_indicado: o brief traz quem indicou, a empresa e o indicado; o link continua proibido", async () => {
    const res = await gerarAbordagemDaFila(fakePool() as never, {
      ...entradaBase,
      indicacao: {
        indicado_por_nome: "Maria da Cross",
        empresa: "Cross Experience",
        nome_indicado: "João Cx",
      },
    });
    expect(res.ok).toBe(true);
    const chamada = vi.mocked(runModelCall).mock.calls[0]?.[2] as unknown as Record<string, unknown>;
    const brief = (chamada.messages as { content: string }[])[0]?.content ?? "";
    expect(brief).toContain("Empresa: Cross Experience");
    expect(brief).toContain(
      "Origem: contato_indicado — Maria da Cross da Cross Experience passou o contato de João Cx e disse que é ele quem decide.",
    );
    expect(brief).toContain("Origem: site_gerado — o site desta empresa já está pronto e publicado.");
    expect(brief).toContain("Site (CONTEXTO SEU — NÃO ESCREVA O LINK NA MENSAGEM)");
    expect(brief).toContain("apresentando-se como quem foi indicado por essa pessoa");
    // O texto gerado não contém o link do site (validarTextoDaAbordagem).
    expect(validarTextoDaAbordagem(`Olá, João! Veja ${entradaBase.siteUrl} que ficou pronto`, entradaBase.siteUrl)).not.toContain(
      "app.seunegociofralib.site",
    );
  });

  it("sócio-administrador: o brief traz a linha do QSA com o nome completo", async () => {
    mocks.leadSocio = "Gabriela Silva";
    const res = await gerarAbordagemDaFila(fakePool() as never, entradaBase);
    expect(res.ok).toBe(true);
    const chamada = vi.mocked(runModelCall).mock.calls[0]?.[2] as unknown as Record<string, unknown>;
    const brief = (chamada.messages as { content: string }[])[0]?.content ?? "";
    expect(brief).toContain(
      'Sócio-administrador (QSA — dado público da Receita): Gabriela Silva — chame-o pelo primeiro nome na abertura ("Oi, Gabriela, …").',
    );
  });

  it("sem sócio: o brief fica idêntico ao de hoje, sem linha do QSA", async () => {
    const res = await gerarAbordagemDaFila(fakePool() as never, entradaBase);
    expect(res.ok).toBe(true);
    const chamada = vi.mocked(runModelCall).mock.calls[0]?.[2] as unknown as Record<string, unknown>;
    const brief = (chamada.messages as { content: string }[])[0]?.content ?? "";
    expect(brief).not.toContain("Sócio-administrador");
    expect(brief).not.toContain("QSA");
  });

  it("follow-up: o brief também traz a linha do sócio", async () => {
    mocks.leadSocio = "Gabriela Silva";
    const res = await gerarAbordagemDaFila(fakePool() as never, {
      ...entradaBase,
      finalidade: "followup",
      primeiraMensagem: "Olá! Seu site ficou pronto.",
    });
    expect(res.ok).toBe(true);
    const chamada = vi.mocked(runModelCall).mock.calls[0]?.[2] as unknown as Record<string, unknown>;
    const brief = (chamada.messages as { content: string }[])[0]?.content ?? "";
    expect(brief).toContain("SEGUNDA mensagem (follow-up)");
    expect(brief).toContain("Sócio-administrador (QSA — dado público da Receita): Gabriela Silva");
  });

  it("modelo fora do ar: sem texto, nunca fallback fixo", async () => {
    mocks.modelThrows = new Error("503 do provedor");
    const res = await gerarAbordagemDaFila(fakePool() as never, entradaBase);
    expect(res).toEqual({ ok: false, reason: "modelo_indisponivel" });
  });

  it("agente sem versão publicada: sem texto", async () => {
    mocks.agentConfig = null;
    const res = await gerarAbordagemDaFila(fakePool() as never, entradaBase);
    expect(res).toEqual({ ok: false, reason: "sem_agente_publicado" });
    expect(vi.mocked(runModelCall)).not.toHaveBeenCalled();
  });

  it("modelo devolve só o link: nada para enviar", async () => {
    mocks.modelText = "https://app.seunegociofralib.site/sites/2/demo/";
    const res = await gerarAbordagemDaFila(fakePool() as never, entradaBase);
    expect(res).toEqual({ ok: false, reason: "vazio" });
  });

  it("sabotagem: o texto que sai não é o texto fixo antigo", async () => {
    const res = await gerarAbordagemDaFila(fakePool() as never, entradaBase);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.texto).not.toContain("segue o link exclusivo do seu site já publicado");
      expect(res.texto).not.toContain("http");
    }
  });

  it("bloco do tenant: nome customizado vira template no prompt base", async () => {
    mocks.agentConfig = { ...mocks.agentConfig, systemPrompt: "Você é o Franz, da FraLib." };
    mocks.tenantCopy = {
      tenantId: 89,
      agent: { agent_name: "Robb", base_mode: "custom", personality: "Direto, sem rodeio." },
    };
    const res = await gerarAbordagemDaFila(fakePool() as never, entradaBase);
    expect(res.ok).toBe(true);
    const chamada = vi.mocked(runModelCall).mock.calls[0]?.[2] as unknown as Record<string, unknown>;
    expect(String(chamada.system)).toContain("Você é o Robb, da FraLib.");
    expect(String(chamada.system)).not.toContain("Franz");
    expect(String(chamada.system)).not.toContain("Ignore o nome Franz");
    expect(String(chamada.system)).toContain("CONFIGURACAO DO TENANT");
    expect(String(chamada.system)).toContain("Personalidade: Direto, sem rodeio.");
  });

  it("bloco do tenant: sem cópia, o prompt segue como hoje", async () => {
    const res = await gerarAbordagemDaFila(fakePool() as never, entradaBase);
    expect(res.ok).toBe(true);
    const chamada = vi.mocked(runModelCall).mock.calls[0]?.[2] as unknown as Record<string, unknown>;
    expect(String(chamada.system)).not.toContain("CONFIGURACAO DO TENANT");
  });

  it("bloco do tenant: flag desligada = prompt como hoje, mesmo com cópia", async () => {
    mocks.agentConfig = { ...mocks.agentConfig, systemPrompt: "Você é o Franz, da FraLib." };
    mocks.tenantCopy = {
      tenantId: 89,
      agent: { agent_name: "Robb", base_mode: "custom", personality: "Direto, sem rodeio." },
    };
    mocks.tenantAtivo = false;
    const res = await gerarAbordagemDaFila(fakePool() as never, entradaBase);
    expect(res.ok).toBe(true);
    const chamada = vi.mocked(runModelCall).mock.calls[0]?.[2] as unknown as Record<string, unknown>;
    expect(String(chamada.system)).toContain("Você é o Franz, da FraLib.");
    expect(String(chamada.system)).not.toContain("CONFIGURACAO DO TENANT");
    expect(String(chamada.system)).not.toContain("Robb");
  });

  it("bloco do tenant: não duplica quando o prompt já o traz", async () => {
    mocks.agentConfig = {
      ...mocks.agentConfig,
      systemPrompt: "Você é o Robb, da FraLib.\n\n[CONFIGURACAO DO TENANT]\nSeu nome é Robb. Apresente-se como Robb e assine como Robb.",
    };
    mocks.tenantCopy = {
      tenantId: 89,
      agent: { agent_name: "Robb", base_mode: "custom" },
    };
    const res = await gerarAbordagemDaFila(fakePool() as never, entradaBase);
    expect(res.ok).toBe(true);
    const chamada = vi.mocked(runModelCall).mock.calls[0]?.[2] as unknown as Record<string, unknown>;
    expect(String(chamada.system).split("CONFIGURACAO DO TENANT")).toHaveLength(2);
  });

  it("follow-up: o brief usa os dias do knob da campanha", async () => {
    const res = await gerarAbordagemDaFila(fakePool() as never, {
      ...entradaBase,
      finalidade: "followup",
      diasDesdeAbordagem: 3,
      primeiraMensagem: "Olá! Seu site ficou pronto.",
    });
    expect(res.ok).toBe(true);
    const chamada = vi.mocked(runModelCall).mock.calls[0]?.[2] as unknown as Record<string, unknown>;
    const brief = (chamada.messages as { content: string }[])[0]?.content ?? "";
    expect(brief).toContain("3 dias após a primeira");
  });
});
