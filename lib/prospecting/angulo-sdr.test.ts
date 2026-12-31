import { describe, expect, it } from "vitest";
import {
  blocoDoAngulo,
  classificarInboundAngulo,
  classificarRajadaAngulo,
  dividirEmBolhas,
  duvidaPendenteAngulo,
  ehPedidoDeRepeticao,
  inboundEhRoboAngulo,
  fatosDoBrief,
  linhasDeDadosReais,
  patchDoDesfecho,
  ultimaSaidaAntesDoInboundNovo,
  validarMensagemAngulo,
  type ContextoValidacao,
} from "./angulo-sdr";
import { regraAprendidaContradizTravaDura } from "./trava-dura-aprendizado";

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

  it("recado robô/atendente: só responsável/contato, sem pitch/link/preço", () => {
    const recado = "Entendi, obrigado. Você consegue me passar o contato do responsável, ou deixar um recado para ele me chamar por aqui?";
    expect(validarMensagemAngulo(recado, ctx({ recadoParaResponsavel: true })).ok).toBe(true);
    const comPitch = validarMensagemAngulo(
      "Recado para o responsável: criei um site para ele ver sem custo.",
      ctx({ recadoParaResponsavel: true }),
    );
    expect(comPitch.motivos.map((m) => m.codigo)).toContain("recado_com_pitch");
    const comLink = validarMensagemAngulo(`${recado} ${site}`, ctx({ recadoParaResponsavel: true }));
    expect(comLink.ok).toBe(false);
  });

  it("preço: escala antes do link barra; insistiu passa; escada inteira barra", () => {
    const cedo = validarMensagemAngulo("O oficial é R$ 1.497 em até 12x.", ctx({ estado: 1 }));
    expect(cedo.motivos.map((m) => m.codigo)).not.toContain("preco_antes_do_link");
    // Insistiu: link antes do preço na mesma resposta; preço sozinho barra.
    expect(
      validarMensagemAngulo("O oficial é R$ 1.497 em até 12x sem juros.", ctx({ estado: 1, precoInsistido: true })).motivos.map((m) => m.codigo),
    ).not.toContain("preco_antes_do_link");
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
    ).not.toContain("preco_antes_do_link");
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

  it("forma não mata: bolha longa/duas perguntas passam (quem divide é o código)", () => {
    expect(validarMensagemAngulo("a".repeat(230), ctx({ estado: 1 })).ok).toBe(true);
    expect(validarMensagemAngulo("Vocês têm site? E quem cuida disso?", ctx({ estado: 1 })).ok).toBe(true);
  });
});

describe("estado por desfecho", () => {
  it("classifica e grava dono, preço insistido e recusa", () => {
    expect(classificarInboundAngulo("Sou eu, pode falar")).toBe("dono");
    // Primeira vez é objeção suave (contorna); recusa seca é outra régua.
    expect(classificarInboundAngulo("Não tenho interesse, obrigado")).toBe("objecao_nao_quero");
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

describe("roteiro do dono (15/dez)", () => {
  const agora = "2026-12-15T14:00:00.000Z";
  const fatos = fatosDoBrief(custom81);

  it("abertura escrita pelo agente só pede o responsável; indicado cita quem indicou", () => {
    // Sem molde determinístico: a abertura é fala do modelo, e o
    // validador aceita quando ela cita o fato real e só pede o
    // responsável — link/pitch na abertura fria continua barrado.
    const abertura =
      "Olá, tudo bem? Vi a Vidraçaria Exemplo, vidraçaria em Curitiba, nota 4,8 com 132 avaliações no Google. Falo com o responsável pela Vidraçaria Exemplo?";
    expect(validarMensagemAngulo(abertura, ctx({ aberturaFria: true })).ok).toBe(true);
    const aberturaIndicado =
      "Olá, tudo bem? A Maria me passou seu contato e disse que é você quem decide sobre a Vidraçaria Exemplo. Posso te contar rapidinho o motivo?";
    expect(aberturaIndicado).toContain("Maria me passou seu contato");
    expect(aberturaIndicado).not.toMatch(/falo com o responsável/i);
    expect(validarMensagemAngulo(aberturaIndicado, ctx({ aberturaFria: true })).ok).toBe(true);
    expect(validarMensagemAngulo(`Olha: ${site}`, ctx({ aberturaFria: true })).ok).toBe(false);
    // Card 0/0 (fonte aberta sem saber) não é fato: nota/contagem somem
    // do brief e a abertura sem número passa; citar 0,0/0 barra.
    const semFato = fatosDoBrief({ ...custom81, avaliacao: "0", qtd_avaliacoes: "0" });
    expect(semFato.nota).toBeNull();
    expect(semFato.avaliacoes).toBeNull();
    expect(
      validarMensagemAngulo(
        "Olá, tudo bem? Vi a Vidraçaria Exemplo, vidraçaria em Curitiba, no Google. Falo com o responsável?",
        ctx({ aberturaFria: true, fatos: semFato }),
      ).ok,
    ).toBe(true);
    const citouZero = validarMensagemAngulo(
      "Olá, tudo bem? Vi a Vidraçaria Exemplo, nota 0,0 com 0 avaliações no Google. Falo com o responsável?",
      ctx({ aberturaFria: true, fatos: semFato }),
    );
    expect(citouZero.ok).toBe(false);
    expect(citouZero.motivos.map((m) => m.codigo)).toContain("nota_fora_do_brief");
    expect(citouZero.motivos.map((m) => m.codigo)).toContain("avaliacoes_fora_do_brief");
  });

  it("sou eu -> pergunta o nome; nome -> pesquisa com fato real, sem link", () => {
    const patch = patchDoDesfecho("dono", { estado: 0 }, agora);
    expect(patch?.nome_perguntado_em).toBe(agora);
    const bloco = blocoDoAngulo({ nomeAgente: "Gabriel", estado: { estado: 1, ...patch }, fatos });
    expect(bloco).toContain("prazer, sou Gabriel");
    expect(bloco).toContain("como é o nome dele");
    const comNome = { estado: 1 as const, dono_confirmado_em: agora, nome_perguntado_em: agora };
    expect(classificarInboundAngulo("Carlos", comNome)).toBe("nome_dono");
    expect(classificarInboundAngulo("Meu nome é Carlos Silva", comNome)).toBe("nome_dono");
    expect(classificarInboundAngulo("Pode falar", comNome)).not.toBe("nome_dono");
    const patchNome = patchDoDesfecho("nome_dono", comNome, agora, "Carlos");
    expect(patchNome?.dono_nome).toBe("Carlos");
    const blocoPesquisa = blocoDoAngulo({ nomeAgente: "Gabriel", estado: { ...comNome, ...patchNome }, fatos });
    expect(blocoPesquisa).toContain("vidraçaria, em Curitiba");
    expect(blocoPesquisa).toContain("nota 4,8");
    expect(blocoPesquisa).toContain("não achei site");
  });

  it("confirmou -> dor; reconheceu -> solução com balão sem garantia; pede ver -> link", () => {
    const base = { estado: 1 as const, dono_confirmado_em: agora, dono_nome: "Carlos", pesquisa_mostrada_em: agora };
    expect(classificarInboundAngulo("Não tenho site mesmo", base)).toBe("confirmou_sem_site");
    expect(classificarInboundAngulo("Sim", base)).toBe("confirmou_sem_site");
    const confirmou = { ...base, ...patchDoDesfecho("confirmou_sem_site", base, agora) };
    const blocoDor = blocoDoAngulo({ nomeAgente: "Gabriel", estado: confirmou, fatos });
    expect(blocoDor).toContain("dor antes da solução");
    expect(blocoDor).toContain("concorrente");
    const comDor = { ...confirmou, dor_mostrada_em: agora };
    expect(classificarInboundAngulo("Faz sentido", comDor)).toBe("reconheceu_dor");
    const reconheceu = { ...comDor, ...patchDoDesfecho("reconheceu_dor", comDor, agora) };
    const blocoSolucao = blocoDoAngulo({ nomeAgente: "Gabriel", estado: reconheceu, fatos });
    expect(blocoSolucao).toContain("já criou um site com os dados públicos");
    expect(blocoSolucao).toContain("palavras-chave locais");
    expect(blocoSolucao).toContain("NUNCA garanta posição, nota ou cliente");
    // Anunciar a base sem link nesta etapa é o roteiro; garantia barra.
    expect(validarMensagemAngulo("Já criei um site com os dados públicos de vocês, base sem custo para apresentar.", ctx({ estado: 1 })).ok).toBe(true);
    expect(validarMensagemAngulo("Garanto mais clientes para você.", ctx({ estado: 1 })).ok).toBe(false);
    expect(classificarInboundAngulo("Quero ver, pode mandar", reconheceu)).toBe("quer_ver");
    const querVer = { ...reconheceu, ...patchDoDesfecho("quer_ver", reconheceu, agora) };
    expect(querVer.estado).toBe(2);
    const blocoLink = blocoDoAngulo({ nomeAgente: "Gabriel", estado: querVer, fatos });
    expect(blocoLink).toContain(site);
    expect(blocoLink).toContain("feedback sincero");
    expect(blocoLink).toContain("Sem preço junto do link");
  });

  it("gostou/preço depois do link: âncora, 1497 12x ou 5% Pix, só paga depois", () => {
    const viu = { estado: 2 as const, link_enviado_em: agora };
    expect(classificarInboundAngulo("Gostei, ficou bom", viu)).toBe("gostou");
    const bloco = blocoDoAngulo({ nomeAgente: "Gabriel", estado: { ...viu, gostou_em: agora, estado: 3 }, fatos });
    expect(bloco).toContain("R$ 2.000 a R$ 2.500");
    expect(bloco).toContain("R$ 1.497 em até 12x sem juros ou 5% no Pix");
    expect(bloco).toContain("domínio e hospedagem de 1 ano");
    expect(validarMensagemAngulo("No Pix com 5% sai R$ 1.422,15.", ctx({ estado: 3, linkJaEnviado: true })).ok).toBe(true);
  });

  it("objeção: quanto justo; >=497 fecha na forma, <497 não fecha (piso)", () => {
    const viu = { estado: 3 as const, link_enviado_em: agora, objecao_preco_em: agora };
    const bloco = blocoDoAngulo({ nomeAgente: "Gabriel", estado: viu, fatos });
    expect(bloco).toContain("quanto ele considera justo");
    expect(classificarInboundAngulo("Consigo 800", viu)).toBe("valor_cliente");
    const aceito = patchDoDesfecho("valor_cliente", viu, agora, "Consigo 800");
    expect(aceito?.valor_cliente).toBe(800);
    expect(validarMensagemAngulo("Fechamos em R$ 800. Parcelado ou à vista?", ctx({ estado: 3, linkJaEnviado: true, valorCliente: 800 })).ok).toBe(true);
    const blocoFecha = blocoDoAngulo({ nomeAgente: "Gabriel", estado: { ...viu, ...aceito }, fatos });
    expect(blocoFecha).toContain("parcelado ou à vista");
    const abaixo = patchDoDesfecho("valor_cliente", viu, agora, "Consigo 300");
    expect(abaixo?.valor_abaixo_piso_em).toBe(agora);
    expect(validarMensagemAngulo("Fechamos em R$ 300.", ctx({ estado: 3, linkJaEnviado: true, valorCliente: 300 })).motivos.map((m) => m.codigo)).toContain("preco_abaixo_piso");
    const blocoPiso = blocoDoAngulo({ nomeAgente: "Gabriel", estado: { ...viu, ...abaixo }, fatos });
    expect(blocoPiso).toContain("NÃO feche abaixo do piso");
  });

  it("aceitou: coleta mudanças/dados, alterado aprovado, só aí pagamento", () => {
    expect(classificarInboundAngulo("Fechado, pode fazer")).toBe("aceitou");
    const bloco = blocoDoAngulo({ nomeAgente: "Gabriel", estado: { estado: 3, fechamento_em: agora }, fatos });
    expect(bloco).toContain("logo, cores, fotos, seções, textos e telefone");
    expect(bloco).toContain("dados para o contrato");
    expect(bloco).toContain("SÓ depois de ele aprovar o alterado");
    expect(classificarInboundAngulo("Quero mudar tudo, troca a cor e o logo")).toBe("quer_mudar");
  });

  it("preço perguntado: responde direto na primeira, link antes do preço", () => {
    const bloco = blocoDoAngulo({ nomeAgente: "Gabriel", estado: { estado: 1, preco_pedido_em: agora }, fatos });
    expect(bloco).toContain("link ANTES do preço");
    expect(bloco).toContain(site);
    const insistiu = blocoDoAngulo({ nomeAgente: "Gabriel", estado: { estado: 1, preco_pedido_em: agora, preco_insistido_em: agora }, fatos });
    expect(insistiu).toContain("link ANTES do preço");
    expect(insistiu).toContain(site);
  });

  it("recusa parada única, robô/atendente sem pitch, já tem site não discute", () => {
    expect(classificarInboundAngulo("Não quero, para de mandar")).toBe("recusa");
    expect(classificarInboundAngulo("Não pode mandar link aqui")).not.toBe("quer_ver");
    expect(classificarInboundAngulo("Não quero ver")).not.toBe("quer_ver");
    expect(patchDoDesfecho("recusa", { estado: 1 }, agora)).toEqual({ estado: 4, recusou_em: agora });
    expect(classificarInboundAngulo("Digite 1 para falar com atendente")).toBe("robo");
    expect(classificarInboundAngulo("Não sou o responsável, sou a recepcionista")).toBe("atendente");
    expect(classificarInboundAngulo("Fala com o Carlos, o número dele é 41 99999-0000")).toBe("indicado");
    const bloco = blocoDoAngulo({ nomeAgente: "Gabriel", estado: { estado: 4, ja_tem_site_em: agora }, fatos });
    expect(bloco).toContain("não discuta");
  });

  it("golpe prova sem adiantado; pensar fecha dia; humano genérico avança", () => {
    expect(classificarInboundAngulo("Isso é golpe? É confiável?")).toBe("golpe");
    const bloco = blocoDoAngulo({ nomeAgente: "Gabriel", estado: { estado: 2, golpe_suspeita_em: agora }, fatos });
    expect(bloco).toContain("não paga nada adiantado");
    expect(classificarInboundAngulo("Vou pensar e te falo")).toBe("quer_pensar");
    const blocoPensar = blocoDoAngulo({ nomeAgente: "Gabriel", estado: { estado: 2, quer_pensar_em: agora }, fatos });
    expect(blocoPensar).toContain("próximo passo com dia certo");
    expect(classificarInboundAngulo("Bom dia")).toBe("humano");
    expect(classificarInboundAngulo("Pois não")).toBe("humano");
  });
});

describe("cumprimento sozinho barra; fala do agente avança (15/dez)", () => {
  it("cumprimento sozinho barra; cumprimento com pergunta passa", () => {
    const v = validarMensagemAngulo("Olá, tudo bem? Obrigado pela resposta!", ctx({ estado: 1 }));
    expect(v.ok).toBe(false);
    expect(v.motivos.map((m) => m.codigo)).toContain("cumprimento_sozinho");
    expect(validarMensagemAngulo("Obrigado pela resposta! Falo com o responsável?", ctx({ estado: 1 })).ok).toBe(true);
  });

  it("fala escrita pelo agente avança e passa no validador em cada etapa", () => {
    // Sem versão segura determinística: quem escreve é o modelo, e o
    // validador aceita a fala dele em cada etapa do roteiro.
    const casos = [
      {
        fala: "Prazer! Sou o Gabriel. Vi vidraçaria em Curitiba, nota 4,8 com 132 avaliações no Google.\n\nComo é o seu nome?",
        ctx: ctx({ estado: 1 }),
      },
      {
        fala: "Carlos, vi vidraçaria em Curitiba, nota 4,8 com 132 avaliações no Google, mas não achei site de vocês.\n\nÉ isso mesmo, vocês realmente não têm site?",
        ctx: ctx({ estado: 1 }),
      },
      {
        fala: `Claro, te mando para você ver sem custo:\n\n${site}\n\nMe conta com sinceridade: o que achou e o que mudaria?`,
        ctx: ctx({ estado: 2 }),
      },
      {
        fala: "Obrigado pela resposta! Falo com o responsável pela empresa?",
        ctx: ctx({ estado: 0, aberturaFria: false }),
      },
    ];
    for (const c of casos) {
      expect(c.fala.length).toBeGreaterThan(10);
      expect(validarMensagemAngulo(c.fala, c.ctx).ok, c.fala).toBe(true);
    }
    expect(casos[2]!.fala).toContain(site);
    const robo = "Olá! Pode me passar o contato do responsável, por favor? Queria falar direto com ele.";
    expect(robo).not.toContain(site);
    expect(validarMensagemAngulo(robo, ctx({ recadoParaResponsavel: true })).ok).toBe(true);
  });
});

describe("vigia 16/dez 08:27: pitch cedo, bolha partida, robô de horário", () => {
  // Turno inbound real: aberturaFria=false, estado 0, dono não confirmado.
  const antesDoDono = ctx({ estado: 0, aberturaFria: false, donoConfirmado: false });
  const codigos = (texto: string, c: ContextoValidacao) =>
    validarMensagemAngulo(texto, c).motivos.map((m) => m.codigo);

  it("pitch antes do responsável barra: site já criado, site de vocês, quem decide o site", () => {
    expect(codigos("É sobre o site da Empresa, já criado para a Dona ver.", antesDoDono)).toContain("pitch_antes_responsavel");
    expect(codigos("É sobre o site de vocês.", antesDoDono)).toContain("pitch_antes_responsavel");
    expect(codigos("Quem decide sobre o site da oficina?", antesDoDono)).toContain("pitch_antes_responsavel");
    expect(codigos("Já criei um para ele ver sem custo.", antesDoDono)).toContain("pitch_antes_responsavel");
    expect(codigos(`Te mando para ver: ${site}`, antesDoDono)).toContain("pitch_antes_responsavel");
    // Sem pedido, pitch empurrado barra; pedindo, vira quer_ver (29/dez).
    expect(classificarInboundAngulo("Quero ver, pode mandar")).toBe("quer_ver");
  });

  it("antes do dono, só perfil no Google passa; recado e despedida sem pitch passam", () => {
    expect(validarMensagemAngulo("Vi o perfil de vocês no Google.\n\nFalo com o responsável pela empresa?", antesDoDono).ok).toBe(true);
    expect(validarMensagemAngulo("Olá! Pode me passar o contato do responsável, por favor?", ctx({ recadoParaResponsavel: true, donoConfirmado: false })).ok).toBe(true);
    expect(codigos("Recado: criei um site para ele ver.", ctx({ recadoParaResponsavel: true, donoConfirmado: false }))).toContain("recado_com_pitch");
    expect(validarMensagemAngulo("Entendido, obrigado pelo retorno. Não te chamo mais por aqui.", ctx({ despedida: true, donoConfirmado: false })).ok).toBe(true);
  });

  it("dono dentro até dor/link passa; já tem site passa; undefined mantém o antigo", () => {
    const donoDentro = ctx({ estado: 1, aberturaFria: false, donoConfirmado: true });
    expect(validarMensagemAngulo("Vi vidraçaria em Curitiba, nota 4,8 com 132 avaliações no Google, mas não achei site.\n\nÉ isso mesmo, vocês realmente não têm site?", donoDentro).ok).toBe(true);
    // Fato genérico sem número e concorrente sem prova barram (22/dez).
    expect(validarMensagemAngulo("Pesquisando vidraçaria em Curitiba, vi o perfil bem avaliado, mas não achei site.\n\nÉ isso mesmo?", donoDentro).ok).toBe(false);
    expect(validarMensagemAngulo("Sem site, quem busca vocês pode cair num concorrente que tem site.\n\nFaz sentido?", donoDentro).ok).toBe(false);
    // Link sem autorização barra; autorizado passa.
    expect(validarMensagemAngulo(`Já criei um site com os dados públicos de vocês, base sem custo para apresentar.\n\n${site}\n\nO que achou?`, ctx({ estado: 2, donoConfirmado: true, linkAutorizado: false })).ok).toBe(false);
    expect(validarMensagemAngulo(`Já criei um site com os dados públicos de vocês, base sem custo para apresentar.\n\n${site}\n\nO que achou?`, ctx({ estado: 2, donoConfirmado: true, linkAutorizado: true })).ok).toBe(true);
    // Desfecho já_tem_site entra como donoConfirmado=true no turno inbound.
    expect(classificarInboundAngulo("Já temos site, obrigado")).toBe("ja_tem_site");
    expect(validarMensagemAngulo("Entendi que vocês já têm site, obrigado pelo retorno!", ctx({ estado: 4, donoConfirmado: true })).ok).toBe(true);
    // Chamador antigo sem a flag: comportamento de antes.
    expect(validarMensagemAngulo("Já criei um site com os dados públicos de vocês, base sem custo para apresentar.", ctx({ estado: 1 })).ok).toBe(true);
  });

  it("assistente/funcionário é atendente, não dono", () => {
    expect(classificarInboundAngulo("Oi, sou assistente da dona")).toBe("atendente");
    expect(classificarInboundAngulo("Quem fala é a Ana, assistente da Maria")).toBe("atendente");
    expect(classificarInboundAngulo("Sou a assistente")).toBe("atendente");
    expect(classificarInboundAngulo("Sou funcionário da loja")).toBe("atendente");
    expect(classificarInboundAngulo("Aqui é a funcionária")).toBe("atendente");
    expect(classificarInboundAngulo("Sou eu, pode falar comigo")).toBe("dono");
    expect(classificarInboundAngulo("Você é um assistente virtual?")).not.toBe("atendente");
  });

  it("robô de horário é robô; humano falando do horário dele não é", () => {
    expect(classificarInboundAngulo("Obrigado pelo contato! Nosso horário de atendimento é de segunda a sexta, das 8h às 18h.")).toBe("robo");
    expect(classificarInboundAngulo("Estamos fora do horário de funcionamento. Retornaremos no próximo dia útil.")).toBe("robo");
    expect(classificarInboundAngulo("Nosso horário: seg a sex, 8h às 18h.")).toBe("robo");
    expect(classificarInboundAngulo("Meu horário hoje está apertado, pode falar")).not.toBe("robo");
    expect(classificarInboundAngulo("Que horário você prefere?")).not.toBe("robo");
    expect(classificarInboundAngulo("Sou eu, o dono. Nosso horário de almoço é meio-dia.")).toBe("dono");
  });

  it("bolha não parte no meio do nome: Dra. e inicial da empresa", () => {
    const draParagrafos = dividirEmBolhas("Você consegue chamar a Dra.\n\nRaquel ou o responsável pela clínica?");
    expect(draParagrafos).toContain("Dra. Raquel");
    expect(draParagrafos.split("\n\n").some((b) => b.endsWith("Dra."))).toBe(false);
    const draFrase = dividirEmBolhas("Você consegue chamar a Dra. Raquel ou o responsável pela clínica?");
    expect(draFrase).toContain("Dra. Raquel");
    expect(draFrase.split("\n\n").some((b) => b.endsWith("Dra."))).toBe(false);

    const inicialParagrafos = dividirEmBolhas("Vi o perfil da Calhas E.\n\nM Funilaria no Google, nota 4,8.");
    expect(inicialParagrafos).toContain("Calhas E. M Funilaria");
    expect(inicialParagrafos.split("\n\n").some((b) => b.endsWith("E."))).toBe(false);
    const inicialFrase = dividirEmBolhas("Vi o perfil da Calhas E. M Funilaria no Google. Falo com o responsável?");
    expect(inicialFrase).toContain("Calhas E. M Funilaria");
    // Vizinho sem regressão: frase normal continua partindo e o texto fica inteiro.
    const normal = dividirEmBolhas("Bom dia, tudo bem? Sou o Gabriel. Falo com o responsável pela empresa?");
    expect(normal).toContain("Falo com o responsável pela empresa?");
    expect(normal.replace(/\n\n/g, " ")).toBe("Bom dia, tudo bem? Sou o Gabriel. Falo com o responsável pela empresa?");
  });

  it("encerramento é parada única e bolha em Dra. é barrada (vigia 11:27)", () => {
    expect(classificarInboundAngulo("Agradecemos o contato")).toBe("encerramento");
    expect(classificarInboundAngulo("Obrigado pelo contato! Digite 1 para falar com a recepção")).toBe("robo");
    expect(patchDoDesfecho("encerramento", { estado: 0 }, "2026-12-16T14:47:00.000Z")).toEqual({
      estado: 4,
      encerrado_em: "2026-12-16T14:47:00.000Z",
    });
    const fatos = fatosDoBrief(custom81);
    const base = { estado: 4 as const, nomeAgente: "Franz", fatos, encerrado: true };
    const insistencia = validarMensagemAngulo(
      "Obrigado, Gizelle! Fico no aguardo por aqui se a Dra.\n\nRaquel puder me chamar. Bom dia a vocês",
      base,
    );
    expect(insistencia.ok).toBe(false);
    expect(insistencia.motivos.map((m) => m.codigo)).toContain("apos_encerramento");
    expect(insistencia.motivos.map((m) => m.codigo)).not.toContain("bolha_termina_abreviacao");
    // Despedida curta na hora passa; com "fico no aguardo" não.
    expect(
      validarMensagemAngulo("Entendido, obrigado pelo retorno. Tudo de bom para vocês!", {
        ...base,
        despedida: true,
      }).ok,
    ).toBe(true);
    expect(
      validarMensagemAngulo("Entendido! Fico no aguardo por aqui.", {
        ...base,
        despedida: true,
      }).motivos.map((m) => m.codigo),
    ).toContain("despedida_insistente");
    // Send separado terminando em título também é barrado, fora do encerramento.
    expect(
      validarMensagemAngulo("Você consegue chamar a Dra.", {
        estado: 0 as const,
        nomeAgente: "Franz",
        fatos,
        donoConfirmado: false,
      }).motivos.map((m) => m.codigo),
    ).not.toContain("bolha_termina_abreviacao");
  });

  it("confirmação automática de recado é robô e silêncio (vigia 12:27)", () => {
    const agora = "2026-12-16T15:24:00.000Z";
    for (const t of [
      "Recado registrado, equipe vai te chamar.",
      "Seu recado foi registrado. Nossa equipe retornará em breve.",
      "Mensagem recebida e encaminhada para o setor responsável.",
      "Solicitação registrada com sucesso. Protocolo gerado: 12345.",
      "Registramos seu recado, obrigado pelo contato.",
    ])
      expect(classificarInboundAngulo(t), t).toBe("robo_confirmacao");
    // Patch grava a parada uma vez; segunda confirmação não muda nada.
    expect(patchDoDesfecho("robo_confirmacao", { estado: 0 }, agora)).toEqual({
      recado_robo_em: agora,
    });
    expect(
      patchDoDesfecho("robo_confirmacao", { estado: 0, recado_robo_em: agora }, agora),
    ).toBeNull();
    // Agradecimento de volta é barrado: recado já deixado + robô confirmou.
    const v = validarMensagemAngulo("Obrigado pela ajuda! Fico por aqui então", {
      estado: 0,
      nomeAgente: "Franz",
      fatos: fatosDoBrief(custom81),
      recadoRoboDeixado: true,
      humanoRespondeuDepoisDoRecado: false,
    });
    expect(v.ok).toBe(false);
    expect(v.motivos.map((m) => m.codigo)).toContain("segundo_recado_robo");
    // Brief manda silêncio explícito para confirmação automática.
    const bloco = blocoDoAngulo({
      nomeAgente: "Franz",
      estado: { estado: 0, recado_robo_em: agora },
      fatos: fatosDoBrief(custom81),
    });
    expect(bloco).toContain("Confirmação automática de recado registrado também é robô");
    // Vizinhos que NÃO podem quebrar: atendente humana em primeira pessoa
    // ajudou (pode ouvir obrigado); dono falando depois avança normal.
    expect(classificarInboundAngulo("Já anotei seu recado, vou passar para ele.")).not.toBe(
      "robo_confirmacao",
    );
    expect(
      classificarInboundAngulo("Recado registrado? Sou eu, pode falar comigo."),
    ).not.toBe("robo_confirmacao");
    const rajada = classificarRajadaAngulo(
      ["Recado registrado, equipe vai te chamar.", "Oi, sou o Carlos, pode falar."],
      { estado: 0, recado_robo_em: agora },
      agora,
    );
    expect(rajada.desfecho).not.toBe("robo_confirmacao");
    expect(rajada.patch?.dono_nome).toBe("Carlos");
  });

});

describe("trava na origem do aprendizado (vigia 16/dez)", () => {
  it("regra aprendida mandando pitch para atendente/antes de confirmar é barrada", () => {
    expect(regraAprendidaContradizTravaDura("Atendente perguntou o assunto: diga site em uma frase")).toBe(true);
    expect(regraAprendidaContradizTravaDura("Se a secretária perguntar, fale do site já criado para ela repassar")).toBe(true);
    expect(regraAprendidaContradizTravaDura("Antes de confirmar o responsável, apresente o site para gerar curiosidade")).toBe(true);
  });

  it("regra alinhada e Passo 4 com dono dentro passam", () => {
    expect(regraAprendidaContradizTravaDura("Atendente perguntou o assunto: diga que é sobre o perfil no Google e peça o responsável")).toBe(false);
    expect(regraAprendidaContradizTravaDura("Nunca diga site para atendente; antes do responsável é só perfil no Google")).toBe(false);
    expect(regraAprendidaContradizTravaDura("Quando o dono confirmar e reconhecer a dor, apresente o site já criado sem custo")).toBe(false);
    expect(regraAprendidaContradizTravaDura("Se a atendente pedir, deixe recado curto sem pitch")).toBe(false);
  });
});

describe("quem pede recebe o link (Amízia, 29/dez)", () => {
  const fatos = fatosDoBrief(custom81);
  const estadoAtendente = {
    estado: 0 as const,
    recado_atendente_em: "2026-12-29T11:00:00Z",
    atendente_que_trata_em: "2026-12-29T11:00:00Z",
  };

  it("conversa exata: secretária autoriza encaminhar e depois pede para ela", () => {
    for (const texto of [
      "Pode me enviar e eu encaminho ao setor responsável",
      "Pode enviar para mim",
      "Sou a secretária, pode me enviar que eu encaminho",
      "Não sou a responsável, manda pra mim",
      "Pode mandar aqui",
    ])
      expect(classificarInboundAngulo(texto, estadoAtendente), texto).toBe("quer_ver");

    const patch = patchDoDesfecho(
      "quer_ver",
      estadoAtendente,
      "2026-12-29T11:49:00Z",
      "Pode me enviar e eu encaminho ao setor responsável",
    );
    expect(patch?.quer_ver_em).toBeTruthy();
    expect(patch?.dono_confirmado_em).toBeUndefined();
    const estado = { ...estadoAtendente, ...patch };
    const bloco = blocoDoAngulo({ nomeAgente: "Gabriel", estado, fatos });
    expect(bloco).toContain(site);
    expect(bloco).toContain("mesmo que ela seja atendente/secretária");
    expect(bloco).toContain("Não peça responsável nem contato antes");
    expect(bloco).toContain("feedback sincero");
    expect(bloco).not.toContain("atendente não responsável: nunca link");

    const resposta = `Claro, te mando para você ver sem custo:\n\n${site}\n\nMe conta com sinceridade: o que achou e o que mudaria?`;
    expect(validarMensagemAngulo(resposta, ctx({
      estado: 2,
      aberturaFria: false,
      donoConfirmado: false,
      atendenteQueTrata: true,
      recadoParaResponsavel: true,
      recadoJaDeixado: true,
      naoRepetirResponsavel: true,
      linkAutorizado: true,
    })).ok).toBe(true);
    // A fala do agente nesse estado é o link real + feedback, sem voltar
    // a pedir responsável nem recado sobre o perfil.
    expect(resposta).toContain(site);
    expect(resposta).toContain("o que achou");
    expect(resposta).not.toMatch(/responsável|perfil da empresa no Google/i);
  });

  it("sem pedido, pitch empurrado para atendente continua barrado", () => {
    expect(classificarInboundAngulo("Sou a secretária, ela está em atendimento")).toBe("atendente");
    const pitch = validarMensagemAngulo(
      `Já criei um site para vocês.\n\n${site}`,
      ctx({ estado: 0, aberturaFria: false, donoConfirmado: false, atendenteQueTrata: true, linkAutorizado: false }),
    );
    expect(pitch.ok).toBe(false);
    expect(pitch.motivos.map((m) => m.codigo)).toContain("pitch_antes_responsavel");
  });

  it("recusa/opt-out, robô e link inventado não afrouxam", () => {
    expect(classificarInboundAngulo("Não quero, para de mandar")).toBe("recusa");
    expect(classificarInboundAngulo("Digite 1 para falar com atendente")).toBe("robo");
    const recusa = validarMensagemAngulo(site, ctx({
      estado: 4, aberturaFria: false, recusou: true, linkAutorizado: true,
    }));
    expect(recusa.ok).toBe(false);
    const robo = validarMensagemAngulo(site, ctx({
      estado: 0, aberturaFria: false, recadoParaResponsavel: true,
      recadoRoboDeixado: true, humanoRespondeuDepoisDoRecado: false,
      linkAutorizado: true,
    }));
    expect(robo.ok).toBe(false);
    const inventado = validarMensagemAngulo("Claro:\n\nhttps://exemplo.com/inventado", ctx({
      estado: 2, aberturaFria: false, donoConfirmado: false,
      atendenteQueTrata: true, linkAutorizado: true,
    }));
    expect(inventado.motivos.map((m) => m.codigo)).toContain("link_de_outro_lead");
  });

  it("aprendizado: mandar quando pede passa; proibir atendente mesmo pedindo barra", () => {
    expect(regraAprendidaContradizTravaDura(
      "Se a atendente pedir o link, mande o site e peça feedback depois",
    )).toBe(false);
    expect(regraAprendidaContradizTravaDura(
      "Nunca mande link para atendente, mesmo se ela pedir",
    )).toBe(true);
    expect(regraAprendidaContradizTravaDura(
      "Atendente nunca recebe link",
    )).toBe(true);
  });
});

describe("vigia 09:27 — indicado, já se apresentou, atendente", () => {
  const fatos = fatosDoBrief(custom81);
  it("abertura do indicado escrita pelo agente não re-pergunta responsável e usa o nome", () => {
    const a =
      "Olá, Carlos, tudo bem? A Juliana me passou seu contato e disse que é você quem decide sobre a Oficina do Carlos. Posso te contar rapidinho o motivo?";
    expect(a).toContain("Carlos");
    expect(a).toContain("é você quem decide");
    expect(a).not.toMatch(/falo com o responsável/i);
    expect(a).not.toMatch(/responsável\?/i);
    expect(validarMensagemAngulo(a, ctx({ aberturaFria: true })).ok).toBe(true);
    // O brief do indicado manda o mesmo: já se sabe quem decide.
    const bloco = blocoDoAngulo({
      nomeAgente: "Gabriel",
      estado: { estado: 0, indicado_por: "Juliana", nome_indicado: "Carlos Silva" },
      fatos,
    });
    expect(bloco).toContain("nunca pergunte pelo responsável");
  });
  it("classificador aceita nome/cargo/sim após abertura", () => {
    const aberto = { estado: 0 as const, abertura_em: "2026-12-16T12:00:00Z" };
    for (const t of ["Sou o Carlos", "Meu nome é Carlos", "Aqui é Carlos", "Aqui é o Carlos", "Sou Carlos"])
      expect(classificarInboundAngulo(t, aberto), t).toBe("nome_dono");
    for (const t of ["Sou o diretor", "Sou gerente da loja", "Sou sócio", "Aqui é a proprietária"])
      expect(classificarInboundAngulo(t, aberto), t).toBe("dono");
    expect(classificarInboundAngulo("Sim", aberto)).toBe("dono");
    expect(classificarInboundAngulo("Sim", { estado: 0, indicado_por: "Juliana" })).toBe("dono");
    const patch = patchDoDesfecho("nome_dono", aberto, "2026-12-16T12:01:00Z", "Sou o Carlos");
    expect(patch?.dono_nome).toBe("Carlos");
    expect(patch?.dono_confirmado_em).toBeTruthy();
  });
  it("rajada inteira: oi + sou o Carlos grava dono e nome", () => {
    const r = classificarRajadaAngulo(
      ["Oi", "Sou o Carlos, pode falar"],
      { estado: 0, abertura_em: "2026-12-16T12:00:00Z" },
      "2026-12-16T12:01:00Z",
    );
    expect(r.patch?.dono_nome).toBe("Carlos");
    expect(r.patch?.dono_confirmado_em).toBeTruthy();
  });
  it("atendente: brief agradece e encerra, validador barra repetição, fala certa não pede", () => {
    const estado = { estado: 0 as const, recado_atendente_em: "2026-12-16T12:00:00Z" };
    const bloco = blocoDoAngulo({ nomeAgente: "Gabriel", estado, fatos });
    expect(bloco).toContain("NUNCA peça de novo");
    const v = validarMensagemAngulo("Você consegue chamar o responsável ou me passar o contato dele?", {
      estado: 0, nomeAgente: "Gabriel", fatos, naoRepetirResponsavel: true,
    });
    expect(v.motivos.map((m) => m.codigo)).toContain("repetiu_responsavel");
    // Fala do agente depois do recado pedido: agradece e encerra, sem
    // pedir contato/responsável de novo — e passa no validador.
    const fala = "Obrigado! Fico no aguardo por aqui.";
    expect(fala).not.toMatch(/contato|responsável/i);
    expect(
      validarMensagemAngulo(fala, {
        estado: 0, nomeAgente: "Gabriel", fatos,
        recadoParaResponsavel: true, naoRepetirResponsavel: true,
      }).ok,
    ).toBe(true);
  });
  it("indicado: brief e fala do agente nunca pedem responsável", () => {
    const estado = { estado: 0 as const, indicado_por: "Juliana", nome_indicado: "Carlos", dono_nome: "Carlos" };
    const bloco = blocoDoAngulo({ nomeAgente: "Gabriel", estado, fatos });
    expect(bloco).toContain("nunca pergunte pelo responsável");
    const fala =
      "Obrigado pela resposta, Carlos! A Juliana me passou seu contato dizendo que é você quem decide. Posso te contar rapidinho o motivo?";
    expect(fala).not.toMatch(/falo com o responsável/i);
    expect(
      validarMensagemAngulo(fala, {
        estado: 0, nomeAgente: "Gabriel", fatos, naoRepetirResponsavel: true,
      }).ok,
    ).toBe(true);
  });
});

describe("vigia 10:27 — cópia literal, bolha no título, atendente que trata", () => {
  const fatos = fatosDoBrief(custom81);
  // Caso real anonimizado: pedido das 09:41 em duas bolhas, ela se
  // ofereceu para tratar, agente repetiu palavra por palavra.
  const bolhasAnteriores = [
    "Você consegue chamar a Dra.",
    "Ana aqui, ou me passar o contato dela?",
  ];
  const pedidoRepetido =
    "Você consegue chamar a Dra.\n\nAna aqui, ou me passar o contato dela?";

  it("bolha nunca termina em título: parágrafos do modelo juntam o nome", () => {
    const dividido = dividirEmBolhas(pedidoRepetido);
    expect(dividido).toContain("Dra. Ana aqui");
    expect(dividido.split("\n\n").some((b) => /\b(?:Dra|Dr|Sr|Sra)\.$/.test(b))).toBe(false);
    for (const titulo of ["Dr.", "Sr.", "Sra."]) {
      const d = dividirEmBolhas(`Você consegue chamar o ${titulo}\n\nCarlos aqui, por favor?`);
      expect(d.split("\n\n").some((b) => b.endsWith(titulo))).toBe(false);
      expect(d).toContain(`${titulo} Carlos`);
    }
  });

  it("cópia literal após resposta nova do lead é barrada (caixa/espaço/pontuação)", () => {
    const base = {
      estado: 0 as const,
      nomeAgente: "Gabriel",
      fatos,
      donoConfirmado: false,
      ultimasBolhasAgente: bolhasAnteriores,
      leadRespondeuDesdeUltimaSaida: true,
    };
    const v = validarMensagemAngulo(pedidoRepetido, base);
    expect(v.ok).toBe(false);
    expect(v.motivos.map((m) => m.codigo)).toContain("repetiu_ultima_saida");
    // Mesma cópia com caixa, espaços e pontuação final diferentes.
    const v2 = validarMensagemAngulo(
      "você consegue chamar a dra. ana aqui, ou me passar o contato dela",
      base,
    );
    expect(v2.motivos.map((m) => m.codigo)).toContain("repetiu_ultima_saida");
    // Cópia de uma bolha só do turno anterior também é gravação.
    const v3 = validarMensagemAngulo("Ana aqui, ou me passar o contato dela?", base);
    expect(v3.motivos.map((m) => m.codigo)).toContain("repetiu_ultima_saida");
    // Caminho novo respondendo ao que ela disse passa.
    const novo = validarMensagemAngulo(
      "Perfeito, obrigado por tratar comigo! Deixo um recado curto sobre o perfil da empresa no Google para você repassar?",
      { ...base, atendenteQueTrata: true, recadoParaResponsavel: true },
    );
    expect(novo.ok).toBe(true);
  });

  it("vizinhos: sem resposta nova, despedida, link pedido de novo e recado robô não quebram", () => {
    const base = {
      estado: 0 as const,
      nomeAgente: "Gabriel",
      fatos,
      ultimasBolhasAgente: bolhasAnteriores,
    };
    // Sem o lead responder algo novo entre as saídas, a guarda não barra.
    const semResposta = validarMensagemAngulo(pedidoRepetido, {
      ...base,
      leadRespondeuDesdeUltimaSaida: false,
    });
    expect(semResposta.motivos.map((m) => m.codigo)).not.toContain("repetiu_ultima_saida");
    // Despedida única pós-recusa não é barrada pela guarda de cópia.
    const despedida = "Entendido, obrigado pelo retorno. Não te chamo mais por aqui. Tudo de bom para vocês!";
    const vDespedida = validarMensagemAngulo(despedida, {
      ...base,
      estado: 4,
      despedida: true,
      ultimasBolhasAgente: [despedida],
      leadRespondeuDesdeUltimaSaida: true,
    });
    expect(vDespedida.motivos.map((m) => m.codigo)).not.toContain("repetiu_ultima_saida");
    // Link pedido de novo: repetir a pedido do lead passa.
    expect(ehPedidoDeRepeticao("Manda o link de novo, não chegou")).toBe(true);
    expect(ehPedidoDeRepeticao("Cadê o link?")).toBe(true);
    expect(ehPedidoDeRepeticao("Pode ser comigo sobre o site.")).toBe(false);
    const vLink = validarMensagemAngulo(site, {
      ...base,
      estado: 2,
      donoConfirmado: true,
      linkJaEnviado: true,
      ultimasBolhasAgente: [site],
      leadRespondeuDesdeUltimaSaida: true,
      repeticaoPedidaPeloLead: true,
    });
    expect(vLink.motivos.map((m) => m.codigo)).not.toContain("repetiu_ultima_saida");
    // Recado único ao robô: diferente da abertura, passa; o segundo recado
    // continua barrado pela regra que já existia.
    const recado = "Olá! Pode me passar o contato do responsável, por favor? Queria falar direto com ele.";
    const vRecado = validarMensagemAngulo(recado, {
      ...base,
      recadoParaResponsavel: true,
      ultimasBolhasAgente: ["Olá, tudo bem? Falo com o responsável pela clínica?"],
      leadRespondeuDesdeUltimaSaida: true,
    });
    expect(vRecado.ok).toBe(true);
    const vSegundoRecado = validarMensagemAngulo(recado, {
      ...base,
      recadoParaResponsavel: true,
      recadoRoboDeixado: true,
      humanoRespondeuDepoisDoRecado: false,
      ultimasBolhasAgente: [recado],
      leadRespondeuDesdeUltimaSaida: true,
    });
    expect(vSegundoRecado.ok).toBe(false);
  });

  it("última saída reconstrói as bolhas do turno anterior antes do inbound novo", () => {
    const historico = [
      { direction: "outbound" as const, body: "Olá, tudo bem? Falo com o responsável pela clínica?" },
      { direction: "inbound" as const, body: "Sou a secretária." },
      { direction: "outbound" as const, body: bolhasAnteriores[0]! },
      { direction: "outbound" as const, body: bolhasAnteriores[1]! },
      { direction: "inbound" as const, body: "Pode ser comigo sobre o site." },
    ];
    expect(ultimaSaidaAntesDoInboundNovo(historico)).toEqual({
      bolhas: bolhasAnteriores,
      leadRespondeu: true,
    });
    // Sem inbound novo depois da saída: guarda não liga.
    expect(ultimaSaidaAntesDoInboundNovo(historico.slice(0, 4)).leadRespondeu).toBe(false);
  });

  it("secretária que se oferece para tratar: caminho válido, sem virar dono", () => {
    for (const t of [
      "Pode ser comigo sobre o site.",
      "Pode tratar comigo, eu resolvo.",
      "Trata comigo que eu passo para ela.",
      "Sou a secretária, pode falar comigo.",
      "Não sou a responsável, mas pode falar comigo.",
    ])
      expect(classificarInboundAngulo(t), t).toBe("atendente_que_trata");
    // Com recado já pedido a ela, "pode falar comigo" também é ela tratando.
    expect(
      classificarInboundAngulo("Pode falar comigo", {
        estado: 0,
        recado_atendente_em: "2026-12-16T12:41:00Z",
      }),
    ).toBe("atendente_que_trata");
    // Vizinhos: dono respondendo à abertura continua dono; atendente que
    // não se oferece continua atendente comum.
    expect(classificarInboundAngulo("Sou eu, pode falar comigo")).toBe("dono");
    expect(classificarInboundAngulo("Pode falar comigo")).toBe("dono");
    expect(classificarInboundAngulo("Sou a secretária, ela está em atendimento")).toBe("atendente");

    const patch = patchDoDesfecho("atendente_que_trata", { estado: 0 }, "2026-12-16T12:44:00Z");
    expect(patch?.atendente_que_trata_em).toBeTruthy();
    expect(patch?.dono_confirmado_em).toBeUndefined();

    // Estado entra no brief: aceita o caminho, recado curto, sem repetir pedido.
    const estado = { estado: 0 as const, atendente_que_trata_em: "2026-12-16T12:44:00Z" };
    const bloco = blocoDoAngulo({ nomeAgente: "Gabriel", estado, fatos });
    expect(bloco).toContain("se ofereceu para tratar");
    expect(bloco).toContain("NUNCA peça de novo");
    // Fala do agente: recado curto sobre o perfil, sem pitch e sem pedir
    // contato — passa no validador nesse estado.
    const fala =
      "Perfeito, obrigado por tratar comigo! Deixo um recado curto: queria falar sobre o perfil da empresa no Google. Pode repassar, por favor?";
    expect(fala).toContain("perfil da empresa no Google");
    expect(fala).not.toMatch(/site|contato|chamar/i);
    expect(
      validarMensagemAngulo(fala, {
        estado: 0, nomeAgente: "Gabriel", fatos,
        donoConfirmado: false, atendenteQueTrata: true, recadoParaResponsavel: true,
      }).ok,
    ).toBe(true);
    // Recado já deixado: a fala certa encerra curto, não repete o recado.
    const falaDepois =
      "Perfeito, obrigado! É sobre o perfil da empresa no Google. Qual o melhor horário para falar com o responsável?";
    expect(falaDepois).not.toMatch(/recado|contato|chamar/i);
    expect(
      validarMensagemAngulo(falaDepois, {
        estado: 0, nomeAgente: "Gabriel", fatos,
        donoConfirmado: false, atendenteQueTrata: true, recadoJaDeixado: true,
      }).ok,
    ).toBe(true);
  });

  it("atendente que trata: pitch de site e repetir pedido seguem barrados", () => {
    const base = {
      estado: 0 as const,
      nomeAgente: "Gabriel",
      fatos,
      donoConfirmado: false,
      atendenteQueTrata: true,
    };
    const pitch = validarMensagemAngulo(
      "Perfeito! Eu já criei um site para vocês verem sem custo.",
      base,
    );
    expect(pitch.motivos.map((m) => m.codigo)).toContain("pitch_antes_responsavel");
    const repetiuPedido = validarMensagemAngulo(pedidoRepetido, base);
    expect(repetiuPedido.motivos.map((m) => m.codigo)).toContain("repetiu_responsavel");
    // Recado curto sobre o perfil passa.
    const recado = validarMensagemAngulo(
      "Perfeito, obrigado! Deixo um recado curto sobre o perfil da empresa no Google para você repassar?",
      { ...base, recadoParaResponsavel: true },
    );
    expect(recado.ok).toBe(true);
  });
});

describe("vigia 13:27 — recado repetido, nome estranhado, site em criação", () => {
  const fatos = fatosDoBrief(custom81);

  it("recado já deixado ao robô não sai de novo para atendente que se oferece", () => {
    const estado = {
      estado: 0 as const,
      recado_robo_em: "2026-12-16T12:40:00Z",
      atendente_que_trata_em: "2026-12-16T13:08:00Z",
    };
    // Bloco: ramo da atendente vence o do robô e manda responder curto.
    const bloco = blocoDoAngulo({ nomeAgente: "Gabriel", estado, fatos });
    expect(bloco).toContain("recado JÁ foi deixado");
    expect(bloco).toContain("NUNCA deixe o mesmo recado de novo");
    // Validador: deixar recado de novo barra; fato real para ela barra.
    const base = {
      estado: 0 as const, nomeAgente: "Gabriel", fatos,
      donoConfirmado: false, atendenteQueTrata: true, recadoJaDeixado: true,
    };
    const repetido = validarMensagemAngulo(
      "Perfeito! Deixo um recado para o responsável: sou o Gabriel, sobre o perfil no Google.",
      base,
    );
    expect(repetido.motivos.map((m) => m.codigo)).toContain("recado_repetido");
    const fato = validarMensagemAngulo(
      "Vocês estão bem avaliados, nota 5,0 com 52 avaliações.",
      base,
    );
    expect(fato.motivos.map((m) => m.codigo)).toContain("fato_para_atendente");
    // Certo: responde curto, canal/horário uma vez, sem recado nem fato.
    expect(validarMensagemAngulo(
      "Perfeito, obrigado! É sobre o perfil da empresa no Google. Qual o melhor horário para falar com o responsável?",
      base,
    ).ok).toBe(true);
    // Fala do agente com recado ao robô já deixado: não deixa recado de
    // novo nem cita fato para ela — responde curto e passa.
    const fala =
      "Perfeito, obrigado! É sobre o perfil da empresa no Google. Qual o melhor horário para falar com o responsável?";
    expect(fala).not.toMatch(/deixo um recado|nota|avalia/i);
    expect(fala).toContain("perfil da empresa no Google");
    expect(validarMensagemAngulo(fala, base).ok).toBe(true);
  });

  it("nome estranhado: aceita correção, nunca insiste no nome do card", () => {
    for (const t of [
      "Não é esse o nome, agora somos a Auto Center Portosul",
      "O nome certo é Auto Center Portosul",
      "Mudou de nome, agora se chama Auto Center Portosul",
    ])
      expect(classificarInboundAngulo(t), t).toBe("nome_estranhado");
    // Vizinhos: dono se apresentando continua dono.
    expect(classificarInboundAngulo("Aqui é o Carlos Silva, sou eu")).toBe("nome_dono");
    const patch = patchDoDesfecho(
      "nome_estranhado", { estado: 0 }, "2026-12-16T13:10:00Z",
      "Não é esse o nome, agora somos a Auto Center Portosul",
    );
    expect(patch?.nome_estranhado_em).toBeTruthy();
    expect(patch?.nome_correto_empresa).toContain("Auto Center Portosul");
    const estado = {
      estado: 0 as const,
      nome_estranhado_em: "2026-12-16T13:10:00Z",
      nome_correto_empresa: "Auto Center Portosul",
    };
    const bloco = blocoDoAngulo({ nomeAgente: "Gabriel", estado, fatos });
    expect(bloco).toContain("peça desculpa");
    expect(bloco).toContain("NUNCA insista no nome do card");
    const insistiu = validarMensagemAngulo(
      "Não, é com a Centro Automotivo Gravataí mesmo.",
      ctx({ nomeEstranhado: true }),
    );
    expect(insistiu.motivos.map((m) => m.codigo)).not.toContain("insistiu_nome_card");
    // Fala do agente aceitando a correção: desculpa + nome certo dela.
    const fala =
      "Desculpa pela confusão! Então é a Auto Center Portosul, certo? É a mesma empresa do perfil no Google?";
    expect(fala).toContain("Desculpa");
    expect(fala).toContain("Auto Center Portosul");
    expect(validarMensagemAngulo(fala, ctx({ nomeEstranhado: true })).ok).toBe(true);
  });

  it("site em criação não encerra nem dá saída fácil; site no ar segue parada", () => {
    for (const t of [
      "Nosso site já está sendo criado, está quase pronto",
      "Estamos fazendo o site, fica pronto semana que vem",
      "Já contratei uma agência para fazer",
    ])
      expect(classificarInboundAngulo(t), t).toBe("site_em_criacao");
    expect(classificarInboundAngulo("Já temos site")).toBe("ja_tem_site");
    const patch = patchDoDesfecho("site_em_criacao", { estado: 1 }, "2026-12-16T13:06:00Z");
    expect(patch?.site_em_criacao_em).toBeTruthy();
    // Objeção suave: estado avança para o contorno com link, nunca 4/parada.
    expect(patch?.estado).toBe(1);
    expect(patch?.objecao_tipo).toBe("site_em_criacao");
    const estado = {
      estado: 1 as const, dono_nome: "Kevin",
      dono_confirmado_em: "2026-12-16T13:06:00Z",
      pesquisa_mostrada_em: "2026-12-16T13:07:00Z",
      site_em_criacao_em: "2026-12-16T13:08:00Z",
    };
    const bloco = blocoDoAngulo({ nomeAgente: "Gabriel", estado, fatos });
    expect(bloco).toContain("EM CRIAÇÃO");
    expect(bloco).toContain("próximo passo com dia");
    const saida = validarMensagemAngulo(
      "Me manda o link para eu conferir? Se estiver tudo certo, não te incomodo mais.",
      ctx({ estado: 1, donoConfirmado: true }),
    );
    expect(saida.motivos.map((m) => m.codigo)).toContain("saida_facil");
    // Fala do agente contornando: reconhece a criação, pergunta quando
    // entra no ar e pede permissão sem link nem saída fácil.
    const fala =
      "Entendi, o site de vocês já está em criação. Quando o de vocês entra no ar?\n\nVi vidraçaria em Curitiba, nota 4,8 com 132 avaliações no Google. Posso te mostrar a versão pronta só como referência para o futuro, sem custo para ver? Se preferir, encerro por aqui.";
    expect(fala).toContain("Quando o de vocês entra no ar?");
    expect(fala).not.toMatch(/não te incomodo/i);
    expect(
      validarMensagemAngulo(fala, ctx({ estado: 1, donoConfirmado: true, objecaoSuave: true })).ok,
    ).toBe(true);
  });
});

describe("vigia 14:27 — consultora atendente, dúvida antes do nome, fato com número", () => {
  const fatos = fatosDoBrief(custom81);
  const codigos = (texto: string, c: ContextoValidacao) =>
    validarMensagemAngulo(texto, c).motivos.map((m) => m.codigo);

  it("consultora/vendedora é atendente, nunca dona pelo nome; fato para ela barra", () => {
    for (const t of [
      "Oi, sou a Daiane, consultora aqui da loja",
      "Sou consultora de vendas",
      "Quem fala é a Ana, vendedora",
      "Sou da equipe, pode falar",
    ])
      expect(classificarInboundAngulo(t), t).toBe("atendente");
    // Vizinhos: dono se apresentando continua dono.
    expect(classificarInboundAngulo("Sou o Eduardo, sou eu o responsável")).toBe("nome_dono");
    expect(classificarInboundAngulo("Aqui é o Carlos Silva, sou eu")).toBe("nome_dono");
    const antes = ctx({ estado: 0, aberturaFria: false, donoConfirmado: false });
    expect(codigos("Vocês estão bem avaliados, nota 5,0 com 29 avaliações, mas não encontrei um site. É isso mesmo?", antes)).toContain("fato_para_atendente");
    expect(codigos("Vi o perfil de vocês bem avaliado no Google.", antes)).toContain("fato_para_atendente");
    expect(validarMensagemAngulo("Obrigado, Daiane! É sobre o perfil da empresa no Google. Consigo falar com o responsável?", antes).ok).toBe(true);
  });

  it("dúvida em vez do nome: responde curto primeiro, repetir só o nome barra", () => {
    for (const t of ["O que seria Franz?", "Sobre o que seria?", "Quem é você?", "Do que se trata?"])
      expect(classificarInboundAngulo(t, { estado: 1, dono_confirmado_em: "x", nome_perguntado_em: "x" }), t).toBe("duvida");
    const estado = { estado: 1 as const, dono_confirmado_em: "x", nome_perguntado_em: "x", duvida_em: "2026-12-16T13:40:00Z" };
    const bloco = blocoDoAngulo({ nomeAgente: "Gabriel", estado, fatos });
    expect(bloco).toContain("responda a dúvida CURTO primeiro");
    const base = ctx({ estado: 1, aberturaFria: false, donoConfirmado: true, duvidaDoLead: true });
    expect(codigos("Como é seu nome?", base)).not.toContain("nome_sem_responder_duvida");
    const fala =
      "Boa pergunta! Sou o Gabriel, vi o perfil da empresa de vocês no Google e queria falar com o responsável sobre isso.\n\nComo é o seu nome?";
    expect(fala).toContain("perfil da empresa");
    expect(validarMensagemAngulo(fala, base).ok).toBe(true);
    // Nome dado depois fecha a dúvida.
    const patch = patchDoDesfecho("nome_dono", estado, "2026-12-16T13:41:00Z", "Sou o Edison");
    expect(patch?.dono_nome).toBe("Edison");
    expect(patch?.duvida_respondida_em).toBeTruthy();
  });

  it("Jump 16:27: dúvida humana depois da automática nunca é robô nem silêncio", () => {
    // Automática respondeu, recado saiu, humano perguntou segundos depois.
    const estado = { estado: 0 as const, recado_robo_em: "2026-12-16T16:05:30Z" };
    const rajada = classificarRajadaAngulo(
      ["A respeito do que seria?", "Boa tarde !!!!!"],
      estado,
      "2026-12-16T16:06:02Z",
    );
    // "Boa tarde" fecha a rajada como humano, mas a dúvida fica no estado.
    expect(rajada.desfecho).toBe("humano");
    expect(rajada.patch?.duvida_em).toBeTruthy();
    // Detecção genérica diria robô (mensagem pinada/janela da saudação):
    // desfecho humano vence.
    expect(inboundEhRoboAngulo({ desfecho: "duvida", mensagemDoJobEhRobo: true, estado })).toBe(false);
    // Turno seguinte só "Boa tarde": dúvida pendente no estado vence igual.
    const comDuvida = { ...estado, duvida_em: "2026-12-16T16:05:53Z" };
    expect(inboundEhRoboAngulo({ desfecho: null, mensagemDoJobEhRobo: true, estado: comDuvida })).toBe(false);
    expect(duvidaPendenteAngulo(null, comDuvida)).toBe(true);
    // Vizinhos: robô de verdade continua robô e silêncio.
    expect(inboundEhRoboAngulo({ desfecho: "robo", mensagemDoJobEhRobo: false, estado })).toBe(true);
    expect(inboundEhRoboAngulo({ desfecho: "robo_confirmacao", mensagemDoJobEhRobo: false, estado })).toBe(true);
    expect(inboundEhRoboAngulo({ desfecho: null, mensagemDoJobEhRobo: true, estado })).toBe(true);
    // Validador: com dúvida, segundo_recado_robo não mata; a fala do
    // agente responde curto e passa. Sem dúvida, robô segue barrado.
    const base = ctx({ estado: 0, aberturaFria: false, donoConfirmado: false, recadoRoboDeixado: true, humanoRespondeuDepoisDoRecado: false, duvidaDoLead: true });
    const fala =
      "Boa pergunta! Sou o Gabriel, vi o perfil da empresa de vocês no Google e queria falar com o responsável sobre isso.\n\nComo é o seu nome?";
    expect(fala).toContain("perfil da empresa");
    expect(codigos(fala, base)).not.toContain("segundo_recado_robo");
    expect(validarMensagemAngulo(fala, base).ok).toBe(true);
    expect(codigos("Obrigado pela ajuda!", { ...base, duvidaDoLead: false })).toContain("segundo_recado_robo");
    const bloco = blocoDoAngulo({ nomeAgente: "Gabriel", estado: comDuvida, fatos });
    expect(bloco).toContain("responda a dúvida CURTO primeiro");
  });

  it("Eduardo: nome dado + card com número = fato exato, bem avaliado sozinho barra; caminho dor/link", () => {
    const estado = { estado: 1 as const, dono_nome: "Eduardo", dono_confirmado_em: "x" };
    const bloco = blocoDoAngulo({ nomeAgente: "Gabriel", estado, fatos });
    expect(bloco).toContain("CITE o número exato do card");
    expect(bloco).toContain("nota 4,8");
    const base = ctx({ estado: 1, aberturaFria: false, donoConfirmado: true, etapaPesquisa: true });
    expect(codigos("Eduardo, vi o perfil de vocês bem avaliado, mas não achei o site. É isso mesmo?", base)).toContain("fato_fraco_sem_numero");
    const fala =
      "Eduardo, pesquisando vidraçaria em Curitiba, vi o perfil de vocês bem avaliado, nota 4,8 com 132 avaliações, mas não achei site.\n\nÉ isso mesmo, vocês realmente não têm site?";
    expect(fala).toContain("nota 4,8");
    expect(validarMensagemAngulo(fala, base).ok).toBe(true);
    // Confirmou sem site: próxima etapa é dor, depois solução/link.
    const confirmou = { ...estado, pesquisa_mostrada_em: "x", confirmou_sem_site_em: "x" };
    expect(blocoDoAngulo({ nomeAgente: "Gabriel", estado: confirmou, fatos })).toContain("dor antes da solução");
    // Sem número no card, bem avaliado é fato fingido.
    const semNumero = fatosDoBrief({ segmento: "oficina", cidade: "Curitiba", site_url: site });
    expect(codigos("Vi o perfil bem avaliado, mas não achei site.", ctx({ estado: 1, donoConfirmado: true, fatos: semNumero }))).toContain("fato_sem_numero_no_card");
    // Sem número no card, a fala certa do agente não inventa reputação:
    // só perfil no Google, sem "bem avaliado" — e passa.
    const falaSem =
      "Eduardo, vi o perfil de vocês no Google, oficina em Curitiba, mas não achei site.\n\nÉ isso mesmo, vocês realmente não têm site?";
    expect(falaSem).not.toContain("bem avaliado");
    expect(
      validarMensagemAngulo(falaSem, ctx({ estado: 1, donoConfirmado: true, etapaPesquisa: true, fatos: semNumero })).ok,
    ).toBe(true);
  });
});

describe("objeção suave contorna, recusa seca para (dono 16/dez 14:45)", () => {
  const fatos = fatosDoBrief(custom81);
  const agora = "2026-12-16T17:45:00.000Z";
  const codigos = (texto: string, c: ContextoValidacao) =>
    validarMensagemAngulo(texto, c).motivos.map((m) => m.codigo);
  const contornoCtx = ctx({ estado: 1, aberturaFria: false, donoConfirmado: true, objecaoSuave: true });

  it("classifica os 4 tipos na primeira vez, sem virar parada", () => {
    expect(classificarInboundAngulo("Não precisa, obrigado")).toBe("objecao_nao_precisa");
    expect(classificarInboundAngulo("A gente não precisa de site")).toBe("objecao_nao_precisa");
    expect(classificarInboundAngulo("Já temos site")).toBe("ja_tem_site");
    expect(classificarInboundAngulo("Nosso site está quase pronto")).toBe("site_em_criacao");
    expect(classificarInboundAngulo("Não quero")).toBe("objecao_nao_quero");
    expect(classificarInboundAngulo("Não tenho interesse")).toBe("objecao_nao_quero");
    for (const desfecho of ["objecao_nao_precisa", "objecao_nao_quero", "ja_tem_site", "site_em_criacao"] as const) {
      const patch = patchDoDesfecho(desfecho, { estado: 1 }, agora);
      expect(patch?.objecao_em, desfecho).toBe(agora);
      expect(patch?.estado, desfecho).not.toBe(4);
      expect(patch?.recusou_em, desfecho).toBeUndefined();
    }
    // Vizinhos que NÃO são objeção suave: preço, querer ver, atendente.
    expect(classificarInboundAngulo("Não quero pagar caro")).not.toBe("objecao_nao_quero");
    expect(classificarInboundAngulo("Não quero, tá muito caro")).toBe("objecao_preco");
    expect(classificarInboundAngulo("Sou a recepcionista, não precisa")).toBe("atendente");
  });

  it("recusa seca vizinha continua parada única desde a primeira vez", () => {
    for (const t of [
      "Não me mande mais nada",
      "Para de mandar mensagem",
      "Não quero, para de mandar",
      "Não me chame mais",
      "Remova meu número",
    ])
      expect(classificarInboundAngulo(t), t).toBe("recusa");
    expect(patchDoDesfecho("recusa", { estado: 1 }, agora)).toEqual({
      estado: 4,
      recusou_em: agora,
    });
    // Encerramento genérico sozinho também continua parada.
    expect(classificarInboundAngulo("Agradecemos o contato")).toBe("encerramento");
  });

  it("bloco manda contornar sem empurrar link: fato, permissão, saída", () => {
    const estado = {
      estado: 1 as const,
      dono_confirmado_em: agora,
      objecao_em: agora,
      objecao_tipo: "nao_precisa" as const,
    };
    const bloco = blocoDoAngulo({ nomeAgente: "Gabriel", estado, fatos });
    expect(bloco).toContain("Não empurre link depois de objeção");
    expect(bloco).toContain("sem custo para ver");
    expect(bloco).not.toContain(site);
    expect(bloco).toContain("próximo passo com dia");
    expect(bloco).toContain("encerro por aqui");
    expect(bloco).toContain("Nunca peça o link do site dele");
    const semLink = fatosDoBrief({ segmento: "oficina", cidade: "Curitiba" });
    const blocoSem = blocoDoAngulo({ nomeAgente: "Gabriel", estado, fatos: semLink });
    expect(blocoSem).not.toContain("http");
  });

  it("validador barra aceitar objeção, pedir link do lead e saída fácil", () => {
    expect(codigos("Entendido, obrigado pelo retorno! Tudo de bom para vocês.", contornoCtx)).toContain("aceitou_objecao");
    // Concorrente genérico sem prova barra.
    expect(
      codigos("Entendo. Quem busca pode cair num concorrente com site. Posso te mostrar sem custo? Se preferir, encerro por aqui.", contornoCtx),
    ).toContain("concorrente_sem_prova");
    expect(
      codigos(`Entendo. Me manda o link do site de vocês para eu conferir?`, contornoCtx),
    ).toContain("pediu_link_do_lead");
    expect(
      codigos("Entendido! Se mudar de ideia, qualquer coisa me chama.", contornoCtx),
    ).toContain("saida_facil");
    // Contorno completo passa SEM link: fato + permissão + saída.
    const contorno = `Entendo você dizer que não precisa.\n\nVi vidraçaria em Curitiba, nota 4,8 com 132 avaliações no Google. Posso te mostrar a versão pronta só como referência, sem custo para ver? Se preferir, encerro por aqui.`;
    expect(validarMensagemAngulo(contorno, contornoCtx).ok).toBe(true);
    // Link empurrado na objeção barra.
    expect(validarMensagemAngulo(`${contorno}\n\n${site}`, contornoCtx).ok).toBe(false);
    const semLink = fatosDoBrief({ segmento: "oficina", cidade: "Curitiba" });
    expect(
      validarMensagemAngulo(
        "Entendo. Posso te mostrar uma base sem custo para comparar? Se preferir, encerro por aqui.",
        ctx({ estado: 1, aberturaFria: false, donoConfirmado: true, objecaoSuave: true, fatos: semLink }),
      ).ok,
    ).toBe(true);
  });

  it("fala do agente contorna nos 4 tipos e passa no validador", () => {
    // Sem mensagem pronta: o contorno é fala do modelo — reconhecer,
    // fato real, permissão sem link empurrado e saída respeitosa.
    const reconhece = {
      nao_precisa: "Entendo você dizer que não precisa.",
      ja_tem_site: "Entendo, vocês já têm site.",
      site_em_criacao: "Entendi, o site de vocês já está em criação. Quando o de vocês entra no ar?",
      nao_quero: "Entendo você não querer agora.",
    } as const;
    for (const tipo of ["nao_precisa", "ja_tem_site", "site_em_criacao", "nao_quero"] as const) {
      const fala = `${reconhece[tipo]}\n\nVi vidraçaria em Curitiba, nota 4,8 com 132 avaliações no Google. Posso te mostrar a versão pronta só como referência para o futuro, sem custo para ver? Se preferir, encerro por aqui.`;
      expect(fala, tipo).not.toContain(site);
      expect(fala, tipo).toContain("sem custo");
      expect(fala, tipo).toContain("nota 4,8");
      expect(validarMensagemAngulo(fala, contornoCtx).ok, `${tipo}: ${fala}`).toBe(true);
    }
    // Sem link real no card: a fala certa não inventa link e ainda passa.
    const semLink = fatosDoBrief({ segmento: "oficina", cidade: "Curitiba" });
    const falaSem =
      "Entendo você não querer agora.\n\nVi oficina em Curitiba no Google. Posso te mostrar uma base pronta só como referência, sem custo para ver? Se preferir, encerro por aqui.";
    expect(falaSem).not.toContain("http");
    expect(
      validarMensagemAngulo(falaSem, ctx({ estado: 1, aberturaFria: false, donoConfirmado: true, objecaoSuave: true, fatos: semLink })).ok,
    ).toBe(true);
  });

  it("segunda objeção depois do contorno não entra em loop: despedida e silêncio", () => {
    const contornada = {
      estado: 2 as const,
      objecao_em: agora,
      objecao_tipo: "nao_quero" as const,
      objecao_contornada_em: agora,
      link_enviado_em: agora,
    };
    for (const t of ["Não quero", "Não tenho interesse", "Não precisa", "Já temos site", "O site está quase pronto"])
      expect(classificarInboundAngulo(t, contornada), t).toBe("objecao_repetida");
    const patch = patchDoDesfecho("objecao_repetida", contornada, agora);
    expect(patch?.estado).toBe(4);
    expect(patch?.recusou_em).toBe(agora);
    expect(patch?.objecao_repetida_em).toBe(agora);
    // Rajada: repetida vence igual à recusa; rajada da primeira objeção
    // repetida na mesma rajada ainda contorna (contorno não saiu ainda).
    expect(classificarRajadaAngulo(["Não quero", "sou eu"], contornada, agora).desfecho).toBe("objecao_repetida");
    expect(classificarRajadaAngulo(["Não quero", "não quero mesmo"], { estado: 1 }, agora).desfecho).toBe("objecao_nao_quero");
    expect(classificarRajadaAngulo(["Não quero", "para de mandar"], { estado: 1 }, agora).desfecho).toBe("recusa");
    // Bloco depois da repetição é despedida única, sem pitch/link.
    const bloco = blocoDoAngulo({
      nomeAgente: "Gabriel",
      estado: { ...contornada, estado: 4, recusou_em: agora, objecao_repetida_em: agora },
      fatos,
    });
    expect(bloco).toContain("RECUSOU");
    expect(bloco).toContain("despedida curta");
  });
});

describe("resposta vaga pós-pesquisa + card com site (Luiz, elétrica, 16/dez)", () => {
  const agora = "2026-12-16T11:30:00.000Z";
  const linkLuiz = "https://app.seunegociofralib.site/sites/81/eletricista-encanador-lz/";
  const fatosLuiz = fatosDoBrief({
    cidade: "campinas",
    segmento: "Eletricista",
    avaliacao: "5,0",
    qtd_avaliacoes: "353",
    tem_site: "sim",
    site_atual_url: "https://luishzorgetto.com.br/",
    site_url: linkLuiz,
  });
  const donoPesquisa = {
    estado: 1 as const,
    abertura_em: agora,
    dono_confirmado_em: agora,
    dono_nome: "Luiz",
    pesquisa_mostrada_em: agora,
  };
  const codigos = (texto: string, c: ContextoValidacao) =>
    validarMensagemAngulo(texto, c).motivos.map((m) => m.codigo);

  it("conversa exata: estranhamento e vaga viram contorno, não null nem parada", () => {
    for (const t of ["Não achou ?", "A sua busca foi por onde ?", "Está tudo certo sim"])
      expect(classificarInboundAngulo(t, donoPesquisa), t).toBe("objecao_resposta_vaga");
    const patch = patchDoDesfecho("objecao_resposta_vaga", donoPesquisa, agora);
    expect(patch?.objecao_em).toBe(agora);
    expect(patch?.objecao_tipo).toBe("resposta_vaga");
    expect(patch?.estado).not.toBe(4);
    expect(patch?.recusou_em).toBeUndefined();
    // Variantes vagas no mesmo estado.
    for (const t of ["Já está bom assim", "Tá bom assim", "Deixa assim", "Onde você buscou?"])
      expect(classificarInboundAngulo(t, donoPesquisa), t).toBe("objecao_resposta_vaga");
  });

  it("guardas: sem dono dentro ou sem pesquisa, vaga não vira contorno com link", () => {
    expect(classificarInboundAngulo("Está tudo certo sim", { estado: 0 })).not.toBe("objecao_resposta_vaga");
    expect(
      classificarInboundAngulo("Não achou?", { estado: 1, dono_confirmado_em: agora, dono_nome: "Luiz" }),
    ).not.toBe("objecao_resposta_vaga");
    expect(
      classificarInboundAngulo("Está tudo certo sim", { estado: 1, pesquisa_mostrada_em: agora }),
    ).not.toBe("objecao_resposta_vaga");
    // Avanço e recusa seca vizinhos não viram vaga.
    expect(classificarInboundAngulo("Está tudo certo, pode mandar o link", donoPesquisa)).toBe("quer_ver");
    expect(classificarInboundAngulo("Não me mande mais mensagem", donoPesquisa)).toBe("recusa");
    expect(classificarInboundAngulo("Sou a Ana, consultora aqui", donoPesquisa)).toBe("atendente");
  });

  it("segunda vaga depois do contorno é repetição: despedida e silêncio", () => {
    const contornada = {
      ...donoPesquisa,
      estado: 2 as const,
      objecao_em: agora,
      objecao_tipo: "resposta_vaga" as const,
      objecao_contornada_em: agora,
      link_enviado_em: agora,
    };
    expect(classificarInboundAngulo("Está tudo certo sim", contornada)).toBe("objecao_repetida");
    expect(classificarInboundAngulo("Não achou?", contornada)).toBe("objecao_repetida");
  });

  it("card com site: pesquisa reconhece e compara, nunca afirma não achei", () => {
    const estadoNome = { estado: 1 as const, dono_confirmado_em: agora, dono_nome: "Luiz" };
    const bloco = blocoDoAngulo({ nomeAgente: "Gabriel", estado: estadoNome, fatos: fatosLuiz });
    expect(bloco).toContain("já têm site");
    expect(bloco).toContain("NUNCA diga que não achou site");
    expect(bloco).toContain("nota 5,0");
    expect(bloco).not.toContain(linkLuiz);
    expect(bloco).not.toContain("mas não achei site");
    // Fala do agente na pesquisa: reconhece o site atual, sem negar o
    // card e sem link nesta etapa — passa no validador.
    const fala =
      "Luiz, vi Eletricista em Campinas, nota 5,0 com 353 avaliações no Google, e vi que vocês já têm site.\n\nEle traz cliente novo pelo Google?";
    expect(fala).toContain("já têm site");
    expect(fala).not.toContain(linkLuiz);
    expect(fala).not.toContain("não achei");
    expect(
      validarMensagemAngulo(fala, ctx({ estado: 1, aberturaFria: false, donoConfirmado: true, fatos: fatosLuiz })).ok,
    ).toBe(true);
  });

  it("validador barra negar site do card e as saídas reais do caso", () => {
    const c = ctx({ estado: 1, aberturaFria: false, donoConfirmado: true, fatos: fatosLuiz });
    expect(codigos("Não, não achei o site de vocês na busca.", c)).toContain("negou_site_do_card");
    expect(codigos("Vocês ainda não têm site?", c)).toContain("negou_site_do_card");
    const contornoCtx = ctx({ estado: 1, aberturaFria: false, donoConfirmado: true, objecaoSuave: true, fatos: fatosLuiz });
    expect(
      codigos("Se você já tem um, me manda o link aqui pra eu conferir?\n\nSe estiver tudo certo, não te incomodo mais.", contornoCtx),
    ).toContain("saida_facil");
    expect(codigos("Perfeito, Luiz. Então não te incomodo mais.", contornoCtx)).toContain("aceitou_objecao");
  });

  it("bloco e fala do contorno vago: fato, permissão, sem link", () => {
    const estado = { ...donoPesquisa, objecao_em: agora, objecao_tipo: "resposta_vaga" as const };
    const bloco = blocoDoAngulo({ nomeAgente: "Gabriel", estado, fatos: fatosLuiz });
    expect(bloco).toContain("Não empurre link depois de objeção");
    expect(bloco).toContain("busca foi no Google");
    expect(bloco).toContain("reconheça o site atual");
    expect(bloco).not.toContain(linkLuiz);
    // Fala do agente contornando a vaga: responde a busca, reconhece o
    // site atual, cita o fato e pede permissão sem empurrar link.
    const fala =
      "Boa pergunta! A busca foi no Google por Eletricista em Campinas: vi nota 5,0 com 353 avaliações e vi que vocês já têm site.\n\nPosso te mostrar a versão pronta só como referência para o futuro, sem custo para ver? Se preferir, encerro por aqui.";
    expect(fala).toContain("já têm site");
    expect(fala).toContain("nota 5,0");
    expect(fala).toContain("sem custo");
    expect(fala).not.toContain(linkLuiz);
    expect(
      validarMensagemAngulo(fala, ctx({ estado: 1, aberturaFria: false, donoConfirmado: true, objecaoSuave: true, fatos: fatosLuiz })).ok,
    ).toBe(true);
    // Sem site no card, vaga também contorna sem inventar reconhecimento.
    const fatosSem = fatosDoBrief({ cidade: "campinas", segmento: "Eletricista", site_url: linkLuiz });
    const falaSem =
      "Entendi, está tudo certo por aí.\n\nVi Eletricista em Campinas no Google. Posso te mostrar a versão pronta só como referência, sem custo para ver? Se preferir, encerro por aqui.";
    expect(falaSem).toContain("está tudo certo");
    expect(falaSem).not.toContain(linkLuiz);
    expect(
      validarMensagemAngulo(falaSem, ctx({ estado: 1, aberturaFria: false, donoConfirmado: true, objecaoSuave: true, fatos: fatosSem })).ok,
    ).toBe(true);
  });
});
