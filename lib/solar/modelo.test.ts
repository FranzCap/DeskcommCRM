import { describe, expect, it } from "vitest";

import { validarProposta } from "@/lib/onboarding/proposta-de-funil";
import { interfaceSettingsSchema } from "@/lib/navigation/interface";
import { camposDoFunilPatchSchema } from "@/lib/schemas/settings";
import { templatePorId } from "@/lib/aparencia/catalogo";
import {
  APARANCIA_SOLAR,
  CAMPANHA_SOLAR,
  CAMPOS_DO_LEAD_SOLAR,
  FUNIL_SOLAR,
  MARCA_SOLAR,
  corpoDaCampanhaSolar,
  interfaceDaEmpresaSolar,
  marcadorSolarDe,
  primeiroNome,
  textoDoRoboSolar,
} from "./modelo";

describe("funil solar", () => {
  it("tem as colunas do caminho do lead, na ordem, com ganho e perda", () => {
    expect(FUNIL_SOLAR.etapas.map((e) => e.nome)).toEqual([
      "Novo",
      "Em conversa",
      "Qualificado",
      "Proposta montando",
      "Proposta apresentada",
      "Aguardando decisão",
      "Dados de financiamento",
      "Financiamento submetido",
      "Aprovado",
      "Negado",
      "Ganho",
      "Perdido",
    ]);
    expect(validarProposta(FUNIL_SOLAR).ok).toBe(true);
  });

  it("só as colunas que o robô sabe mover têm passo; o meio anda por evento provado", () => {
    const comPasso = FUNIL_SOLAR.etapas.filter((e) => e.passo).map((e) => [e.nome, e.passo]);
    expect(comPasso).toEqual([
      ["Novo", "new"],
      ["Em conversa", "contacted"],
      ["Qualificado", "qualified"],
      ["Proposta apresentada", "negotiating"],
      ["Ganho", "won"],
      ["Perdido", "lost"],
    ]);
  });
});

describe("campos do lead solar", () => {
  it("são os seis do desenho e passam no schema do funil", () => {
    expect(CAMPOS_DO_LEAD_SOLAR.map((c) => c.key)).toEqual([
      "consumo_kwh",
      "cidade",
      "telhado",
      "portal_financiamento",
      "parcela",
      "protocolo_financiamento",
    ]);
    expect(camposDoFunilPatchSchema.safeParse([...CAMPOS_DO_LEAD_SOLAR]).success).toBe(true);
  });
});

describe("nome do robô", () => {
  it("nasce com o primeiro nome do cadastro", () => {
    expect(primeiroNome("Maria Clara Souza")).toBe("Maria");
    expect(primeiroNome("  João  Pedro ")).toBe("João");
  });

  it("sem nome utilizável não inventa pessoa", () => {
    expect(primeiroNome(null)).toBe("Atendente");
    expect(primeiroNome("")).toBe("Atendente");
    expect(primeiroNome("123")).toBe("Atendente");
  });
});

describe("texto do robô solar", () => {
  const texto = textoDoRoboSolar({
    nomeDoRobo: "Maria",
    empresa: "Sol do Sul Energia",
    cidadeArea: "Curitiba e região",
  });

  it("se apresenta com o nome escolhido e a empresa dele — nunca outra marca", () => {
    expect(texto).toContain("Você é Maria, da Sol do Sul Energia");
    expect(texto).not.toContain("FraLib");
    expect(texto).toContain("Curitiba e região");
  });

  it("qualifica consumo, cidade e telhado antes de proposta", () => {
    expect(texto).toMatch(/kWh/);
    expect(texto).toMatch(/cidade/i);
    expect(texto).toMatch(/telhado/i);
    expect(texto.indexOf("qualifique")).toBeLessThan(texto.indexOf("prints"));
  });

  it("proposta é a do sistema da empresa, em prints, com sistema/materiais/garantias", () => {
    expect(texto).toContain("prints");
    expect(texto).toMatch(/sistema, dos materiais e das garantias/);
    expect(texto).toMatch(/Nunca monte preço/);
  });

  it("parcela antes do preço final e nunca inventa dado", () => {
    expect(texto).toMatch(/parcela cabe/);
    expect(texto).toMatch(/preço final vem depois da parcela/);
    expect(texto).toMatch(/Nunca invente dado/);
  });

  it("financiamento só com autorização, dados de uma vez, simulação não é aprovação", () => {
    expect(texto).toMatch(/autorização antes de coletar/);
    expect(texto).toMatch(/todos os dados de uma vez/);
    expect(texto).toMatch(/simulação não é aprovação/);
  });
});

describe("campanha, marca e interface de nascimento", () => {
  it("campanha nasce em rascunho com teto e janela", () => {
    expect(CAMPANHA_SOLAR.status).toBe("draft");
    expect(CAMPANHA_SOLAR.teto_diario).toBe(20);
    expect(CAMPANHA_SOLAR.janela_inicio_hora).toBe(8);
    expect(CAMPANHA_SOLAR.janela_fim_hora).toBe(20);
  });

  it("marca neutra Painel com accent laranja, sem logo", () => {
    expect(MARCA_SOLAR.app_name).toBe("Painel");
    expect(MARCA_SOLAR.accent_hex).toBe("#ea580c");
    expect(MARCA_SOLAR).not.toHaveProperty("logo_path");
  });

  it("grafite é o template Carbono do catálogo de aparência", () => {
    expect(templatePorId(APARANCIA_SOLAR.template)?.id).toBe("carbono");
  });

  it("corpo da campanha leva o nome real da empresa, sem variável desconhecida", () => {
    const corpo = corpoDaCampanhaSolar("Sol do Sul Energia");
    expect(corpo).toContain("Aqui é da Sol do Sul Energia.");
    expect(corpo).not.toContain("{{");
  });

  it("interface enxuta passa no schema e abre numa porta visível", () => {
    const iface = interfaceDaEmpresaSolar();
    expect(interfaceSettingsSchema.safeParse(iface).success).toBe(true);
    expect(iface.destinos).toContain("/app/kanban");
    expect(iface.destinos).toContain("/app/connections");
    expect(iface.destinos).not.toContain("/app/prospecting");
    expect(iface.inicio).toBeDefined();
    expect(iface.destinos).toContain(iface.inicio);
  });
});

describe("marcador solar", () => {
  it("lê só marcador com forma de marcador", () => {
    expect(marcadorSolarDe(null)).toBeNull();
    expect(marcadorSolarDe({})).toBeNull();
    expect(marcadorSolarDe({ solar: "sim" })).toBeNull();
    expect(marcadorSolarDe({ solar: { versao_modelo: 1 } })).toBeNull();
    expect(
      marcadorSolarDe({
        solar: {
          versao_modelo: 1,
          versao_texto: 1,
          completo: true,
          nome_do_robo: "Maria",
          campanha: CAMPANHA_SOLAR,
        },
      })?.nome_do_robo,
    ).toBe("Maria");
  });
});
