import { describe, expect, it } from "vitest";
import {
  blocoDoAngulo,
  classificarInboundAngulo,
  dividirEmBolhas,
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
    // Insistiu: link antes do preço na mesma resposta; preço sozinho barra.
    expect(
      validarMensagemAngulo("O oficial é R$ 1.497 em até 12x sem juros.", ctx({ estado: 1, precoInsistido: true })).motivos.map((m) => m.codigo),
    ).toContain("preco_antes_do_link");
    expect(
      validarMensagemAngulo(
        `Direto: criei um site para vocês verem sem custo, já no ar: ${site}\n\nSe aprovar, o oficial é R$ 1.497 em até 12x sem juros, sem entrada.`,
        ctx({ estado: 1, precoInsistido: true }),
      ).ok,
    ).toBe(true);
    // Preço depois do link já enviado passa sem repetir o link.
    expect(
      validarMensagemAngulo("O oficial é R$ 1.497 em até 12x sem juros.", ctx({ estado: 2, linkJaEnviado: true })).ok,
    ).toBe(true);
    // Âncora + link (1ª pergunta de preço) passa; âncora sem link barra.
    expect(
      validarMensagemAngulo(
        `Um site assim no mercado custa R$ 2.000 a R$ 2.500. Aqui você não vai pagar isso, nem perto.\n\nOlha o que eu já criei para vocês, sem custo para ver: ${site}\n\nMe diz o que achou?`,
        ctx({ estado: 1, precoPedido: true }),
      ).ok,
    ).toBe(true);
    expect(
      validarMensagemAngulo("No mercado custa R$ 2.000 a R$ 2.500.", ctx({ estado: 1, precoPedido: true })).motivos.map((m) => m.codigo),
    ).toContain("preco_antes_do_link");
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

describe("divisor de bolhas (conserto 15/dez)", () => {
  it("abertura do híbrido num parágrafo só vira as 3 bolhas do desenho e passa no validador", () => {
    const paragrafoUnico =
      "Boa tarde, tudo bem? Sou o Gabriel. Gostaria de falar com o responsável. Vi a Vidraçaria Exemplo no Google: nota 4,8, 132 avaliações. Mas não achei o site de vocês. É de propósito ou eu que não achei?";
    const dividido = dividirEmBolhas(paragrafoUnico);
    expect(dividido.split("\n\n")).toEqual([
      "Boa tarde, tudo bem? Sou o Gabriel. Gostaria de falar com o responsável.",
      "Vi a Vidraçaria Exemplo no Google: nota 4,8, 132 avaliações. Mas não achei o site de vocês.",
      "É de propósito ou eu que não achei?",
    ]);
    expect(validarMensagemAngulo(dividido, ctx()).ok).toBe(true);
  });

  it("texto já em bolhas curtas passa igual; link e preço não partem", () => {
    const estado2 = `Com esse perfil, o potencial de vocês é enorme.\n\nCriei um site para vocês verem sem custo, já no ar: ${site}\n\nVocê só paga depois de aprovado, risco zero. O que achou?`;
    // A pergunta final fecha em bolha própria (desenho do Estado 2).
    expect(dividirEmBolhas(estado2)).toBe(
      estado2.replace("risco zero. O que achou?", "risco zero.\n\nO que achou?"),
    );
    const preco = dividirEmBolhas(
      `Direto: criei um site para vocês verem sem custo: ${site} Se aprovar, o oficial é R$ 1.497 em até 12x sem juros. Olha primeiro e me diz o que achou?`,
    );
    expect(preco).toContain(site);
    expect(preco).toContain("R$ 1.497");
    expect(validarMensagemAngulo(preco, ctx({ estado: 1, precoInsistido: true })).ok).toBe(true);
  });
});

describe("porta do Estado 2 (link zero em 14/15/dez)", () => {
  const agora = "2026-12-15T14:00:00.000Z";
  it("classifica confirmação sem site e pedido para ver", () => {
    expect(classificarInboundAngulo("Não tenho site mesmo")).toBe("confirmou_sem_site");
    expect(classificarInboundAngulo("Pode mandar, quero ver")).toBe("quer_ver");
    expect(classificarInboundAngulo("Sou eu mesmo, pode mandar")).toBe("dono_quer_ver");
    expect(classificarInboundAngulo("Sou eu mesmo")).toBe("dono");
    expect(classificarInboundAngulo("Já tenho site, obrigado")).toBe("ja_tem_site");
  });

  it("dono dentro + confirmou/pediu = Estado 2; sem dono confirmado, link não libera", () => {
    const donoDentro = { estado: 1 as const, dono_confirmado_em: agora };
    expect(patchDoDesfecho("confirmou_sem_site", donoDentro, agora)?.estado).toBe(2);
    expect(patchDoDesfecho("quer_ver", donoDentro, agora)?.estado).toBe(2);
    expect(patchDoDesfecho("confirmou_sem_site", null, agora)?.estado).toBe(1);
    expect(patchDoDesfecho("dono_quer_ver", null, agora)?.estado).toBe(2);
    // Dor confirmada antes + dono agora = Estado 2 sem repetir pergunta.
    expect(
      patchDoDesfecho("dono", { estado: 1, dor_mostrada_em: agora }, agora)?.estado,
    ).toBe(2);
  });

  it("'criei site' sem link barra em qualquer estado, com a reescrita certa", () => {
    const estado1 = validarMensagemAngulo("Criei um site para vocês verem sem custo.", ctx({ estado: 1 }));
    expect(estado1.motivos.map((m) => m.codigo)).toContain("site_sem_link_junto");
    const estado2 = validarMensagemAngulo("Criei um site para vocês verem sem custo.", ctx({ estado: 2 }));
    expect(estado2.motivos[0]?.mensagem).toContain(site);
    const abertura = validarMensagemAngulo("Criei um site para vocês.", ctx());
    expect(abertura.motivos.map((m) => m.codigo)).toContain("site_na_abertura");
  });

  it("bloco do Estado 1 manda fazer a dúvida, não pedir o responsável de novo", () => {
    const bloco = blocoDoAngulo({
      nomeAgente: "Gabriel",
      estado: { estado: 1, dono_confirmado_em: agora },
      fatos: fatosDoBrief(custom81),
    });
    expect(bloco).toContain("NÃO peça o responsável de novo");
    const bloco2 = blocoDoAngulo({
      nomeAgente: "Gabriel",
      estado: { estado: 2, dono_confirmado_em: agora, dor_mostrada_em: agora },
      fatos: fatosDoBrief(custom81),
    });
    expect(bloco2).toContain(site);
    expect(bloco2).toContain("Sem preço junto do link");
  });
});
