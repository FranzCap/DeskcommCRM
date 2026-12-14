import { describe, expect, it } from "vitest";
import {
  classificarInboundAngulo,
  fatosDoBrief,
  linhasDeDadosReais,
  patchDoDesfecho,
  validarMensagemAngulo,
  type ContextoValidacao,
} from "./angulo-sdr";

const site = "https://app.seunegociofralib.site/sites/81/demo/";
const custom81 = {
  avaliacao: "4,8",
  qtd_avaliacoes: 132,
  segmento: "vidraçaria",
  cidade: "Curitiba",
  site_url: site,
  concorrente: "Vidraçaria Inventada",
};

function ctx(extra: Partial<ContextoValidacao> = {}): ContextoValidacao {
  return {
    estado: 0,
    nomeAgente: "Gabriel",
    fatos: fatosDoBrief(custom81),
    ...extra,
  };
}

describe("brief de dados reais (conserto do 0/13)", () => {
  it("nota e avaliações entram sem ia_pode_ler; concorrente sem conferência sai", () => {
    const linhas = linhasDeDadosReais(custom81);
    expect(linhas).toContainEqual({ chave: "avaliacao", label: "Avaliação", valor: "4,8" });
    expect(linhas).toContainEqual({
      chave: "qtd_avaliacoes",
      label: "Quantidade de avaliações",
      valor: "132",
    });
    expect(linhas.some((l) => l.chave === "concorrente")).toBe(false);
  });

  it("concorrente conferido entra; tem_site chutado sai", () => {
    const linhas = linhasDeDadosReais({
      ...custom81,
      concorrente_conferido: true,
      tem_site: "acho que não",
    });
    expect(linhas.some((l) => l.chave === "concorrente")).toBe(true);
    expect(linhas.some((l) => l.chave === "tem_site")).toBe(false);
  });
});

describe("validador por estado", () => {
  it("Estado 0: abertura do ângulo passa; link frio barra", () => {
    const abertura =
      "Boa tarde, tudo bem?\n\nGostaria de falar com o responsável.\n\nEstava navegando pela internet e percebi uma coisa da vidraçaria de vocês.\n\nQueria confirmar se é de propósito ou não.";
    expect(validarMensagemAngulo(abertura, ctx()).ok).toBe(true);
    const comLink = validarMensagemAngulo(`Olha o site que criei: ${site}`, ctx());
    expect(comLink.ok).toBe(false);
    expect(comLink.motivos.map((m) => m.codigo)).toContain("link_fora_de_estado");
  });

  it("nome errado barra: Franz em tenant do Gabriel; Gabriel passa", () => {
    const errado = validarMensagemAngulo("Prazer. Sou o Franz.", ctx({ estado: 1 }));
    expect(errado.motivos.map((m) => m.codigo)).toContain("nome_errado");
    expect(validarMensagemAngulo("Prazer. Sou o Gabriel.", ctx({ estado: 1 })).ok).toBe(true);
    // Tenant cujo nome configurado é Franz (tenant 2/B2B): passa pelo mesmo caminho genérico.
    expect(
      validarMensagemAngulo("Prazer. Sou o Franz.", ctx({ estado: 1, nomeAgente: "Franz" })).ok,
    ).toBe(true);
    // Dono 14/dez 18:34: só o nome, sem "da FraLib" depois.
    const comMarca = validarMensagemAngulo("Prazer. Sou o Gabriel da FraLib.", ctx({ estado: 1 }));
    expect(comMarca.motivos.map((m) => m.codigo)).toContain("apresentacao_com_marca");
    const franzComMarca = validarMensagemAngulo(
      "Sou o Franz da FraLib.",
      ctx({ estado: 1, nomeAgente: "Franz" }),
    );
    expect(franzComMarca.motivos.map((m) => m.codigo)).toContain("apresentacao_com_marca");
  });

  it("fato fora do brief barra: nota inventada e concorrente não conferido", () => {
    const nota = validarMensagemAngulo("Nota 5,0 no Google, parabéns!", ctx({ estado: 1 }));
    expect(nota.motivos.map((m) => m.codigo)).toContain("nota_fora_do_brief");
    expect(
      validarMensagemAngulo("Nota 4,8 no Google, com 132 avaliações.", ctx({ estado: 1 })).ok,
    ).toBe(true);
    const conc = validarMensagemAngulo(
      "Quantas pessoas fecham com a Vidraçaria Inventada só porque ela tem site?",
      ctx({ estado: 2 }),
    );
    expect(conc.motivos.map((m) => m.codigo)).toContain("concorrente_nao_conferido");
  });

  it("Estado 2: link do lead passa, link de outro barra, promessa de topo barra", () => {
    expect(
      validarMensagemAngulo(`Criei um site para vocês, sem custo para ver.\n\n${site}`, ctx({ estado: 2 })).ok,
    ).toBe(true);
    const outro = validarMensagemAngulo("Veja https://exemplo.com/outro", ctx({ estado: 2 }));
    expect(outro.motivos.map((m) => m.codigo)).toContain("link_de_outro_lead");
    const topo = validarMensagemAngulo(
      "Você vai ficar em primeiro lugar no Google rapidinho.",
      ctx({ estado: 2 }),
    );
    expect(topo.motivos.map((m) => m.codigo)).toContain("promessa_de_topo");
  });

  it("híbrido seção 6: recado ao robô/atendente aceita 'criei um para ele ver sem custo' sem link, se o link existe no brief", () => {
    const recado =
      "Olá! Sou o Gabriel. Recado para o responsável, por favor:\n\nNota 4,8 com 132 avaliações no Google, mas não achei o site de vocês. Criei um para ele ver sem custo. É de propósito ficar sem site?";
    // Com link no brief: passa sem link junto (o link vai só para o dono).
    expect(validarMensagemAngulo(recado, ctx({ recadoParaResponsavel: true })).ok).toBe(true);
    // Sem link daquele lead no brief: barra — não afirma o que não existe.
    const semLink = validarMensagemAngulo(
      recado,
      ctx({ recadoParaResponsavel: true, fatos: { ...fatosDoBrief(custom81), siteUrl: null } }),
    );
    expect(semLink.motivos.map((m) => m.codigo)).toContain("site_sem_link");
    // Link junto no recado continua barrado: link só para o dono.
    const comLink = validarMensagemAngulo(`${recado} ${site}`, ctx({ recadoParaResponsavel: true }));
    expect(comLink.motivos.map((m) => m.codigo)).toContain("link_fora_de_estado");
  });

  it("preço: escala antes do link barra; insistiu passa; escada inteira barra", () => {
    const cedo = validarMensagemAngulo("O oficial é R$ 1.497 em até 12x.", ctx({ estado: 1 }));
    expect(cedo.motivos.map((m) => m.codigo)).toContain("preco_antes_do_link");
    expect(
      validarMensagemAngulo("O oficial é R$ 1.497 em até 12x sem juros.", ctx({ estado: 1, precoInsistido: true })).ok,
    ).toBe(true);
    const escada = validarMensagemAngulo(
      "Tem R$ 1.497, R$ 1.197, R$ 997 e R$ 497.",
      ctx({ estado: 3 }),
    );
    expect(escada.motivos.map((m) => m.codigo)).toContain("escada_inteira");
  });

  it("recusa parada única e robô um recado", () => {
    expect(
      validarMensagemAngulo("Mas olha só mais uma coisa...", ctx({ recusou: true })).motivos.map((m) => m.codigo),
    ).toContain("apos_recusa");
    expect(
      validarMensagemAngulo("Entendi, obrigado pelo seu tempo. Não te mando mais nada. Sucesso aí!", ctx({ recusou: true, despedida: true })).ok,
    ).toBe(true);
    expect(
      validarMensagemAngulo("Alguém aí?", ctx({ recadoRoboDeixado: true })).motivos.map((m) => m.codigo),
    ).toContain("segundo_recado_robo");
  });

  it("bolha longa e duas perguntas barram sem barrar conversa boa", () => {
    const longa = validarMensagemAngulo("a".repeat(230), ctx({ estado: 1 }));
    expect(longa.motivos.map((m) => m.codigo)).toContain("bolha_longa");
    const duas = validarMensagemAngulo("Vocês têm site? E quem cuida disso?", ctx({ estado: 1 }));
    expect(duas.motivos.map((m) => m.codigo)).toContain("duas_perguntas");
  });
});

describe("estado por desfecho", () => {
  it("classifica e grava dono, preço insistido e recusa", () => {
    expect(classificarInboundAngulo("Sou eu, pode falar")).toBe("dono");
    expect(classificarInboundAngulo("Não tenho interesse, obrigado")).toBe("recusa");
    expect(classificarInboundAngulo("Digite 1 para cardápio")).toBe("robo");
    const agora = "2026-12-14T21:00:00.000Z";
    expect(patchDoDesfecho("dono", null, agora)?.estado).toBe(1);
    expect(
      patchDoDesfecho("preco", { estado: 1, preco_pedido_em: agora }, agora)?.preco_insistido_em,
    ).toBe(agora);
    expect(patchDoDesfecho("recusa", { estado: 1 }, agora)).toEqual({ estado: 4, recusou_em: agora });
  });
});
