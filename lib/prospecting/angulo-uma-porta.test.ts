import { describe, it, expect } from "vitest";
import {
  blocoDoAngulo,
  fatosDoBrief,
  tiposFatoCitados,
  validarMensagemAngulo,
  type ContextoValidacao,
  type EstadoDesfechoAngulo,
} from "./angulo-sdr";

// Regra 22/dez (substitui "uma porta até o link"): fato real primeiro nos
// dois braços, concorrente só com prova, link só com autorização.
const link = "https://app.seunegociofralib.site/sites/82/pit-stop/";
const fatos = fatosDoBrief({
  segmento: "oficina mecânica",
  cidade: "Florianópolis",
  avaliacao: "5,0",
  qtd_avaliacoes: "50",
  site_url: link,
});
const ctx: ContextoValidacao = { estado: 1, nomeAgente: "Franz", fatos, donoConfirmado: true };

describe("etapas + fato real + link autorizado (22/dez)", () => {
  it("abertura escrita pelo agente cita fato real e passa; 0/0 não é fato", () => {
    // Sem molde determinístico: quem escreve a abertura é o modelo. O
    // validador aceita a fala dele quando cita nome, serviço, cidade,
    // nota e reviews do card, sem link nem pitch de site.
    const abertura =
      "Olá, tudo bem? Vi a Pit Stop, oficina mecânica em Florianópolis, nota 5,0 com 50 avaliações no Google. Falo com o responsável?";
    expect(abertura).not.toContain(link);
    expect(abertura.toLowerCase()).not.toContain("site");
    expect(tiposFatoCitados(abertura, "Pit Stop", fatos)).toEqual(
      expect.arrayContaining(["nome", "segmento", "cidade", "nota", "reviews"]),
    );
    expect(
      validarMensagemAngulo(abertura, { estado: 0, nomeAgente: "Franz", fatos, aberturaFria: true }).ok,
    ).toBe(true);
    // Fonte aberta grava 0/0 quando não sabe: ausência, não reputação.
    // Nota e contagem somem do brief e citar 0,0/0 barra como invenção.
    const semFato = fatosDoBrief({
      segmento: "oficina mecânica",
      cidade: "Florianópolis",
      avaliacao: "0",
      qtd_avaliacoes: "0",
      site_url: link,
    });
    expect(semFato.nota).toBeNull();
    expect(semFato.avaliacoes).toBeNull();
    const aberturaSemNumero =
      "Olá, tudo bem? Vi a Pit Stop, oficina mecânica em Florianópolis, no Google. Falo com o responsável?";
    expect(
      validarMensagemAngulo(aberturaSemNumero, { estado: 0, nomeAgente: "Franz", fatos: semFato, aberturaFria: true }).ok,
    ).toBe(true);
    const citouZero = validarMensagemAngulo(
      "Olá, tudo bem? Vi a Pit Stop, nota 0,0 com 0 avaliações no Google. Falo com o responsável?",
      { estado: 0, nomeAgente: "Franz", fatos: semFato, aberturaFria: true },
    );
    expect(citouZero.ok).toBe(false);
    expect(citouZero.motivos.map((m) => m.codigo)).toContain("nota_fora_do_brief");
    expect(citouZero.motivos.map((m) => m.codigo)).toContain("avaliacoes_fora_do_brief");
  });

  it("UF solta não vira cidade; abertura do indicado cita quem indicou e o fato", () => {
    const fatosUf = fatosDoBrief({ segmento: "clínica odontológica", cidade: "MT", avaliacao: "4,9", qtd_avaliacoes: "80" });
    expect(fatosUf.cidade).toBeNull();
    // Fala literal do agente para o indicado: cita quem indicou e o fato
    // real, sem transformar a UF em cidade e sem re-perguntar responsável.
    const abertura =
      "Olá, tudo bem? A Maria me passou seu contato e disse que é você quem decide sobre a IMO Odonto, clínica odontológica com nota 4,9 e 80 avaliações no Google. Posso te contar rapidinho o motivo?";
    expect(abertura).not.toContain(" em MT");
    expect(abertura).not.toMatch(/falo com o responsável/i);
    expect(
      validarMensagemAngulo(abertura, { estado: 0, nomeAgente: "Franz", fatos: fatosUf, aberturaFria: true }).ok,
    ).toBe(true);
    const bairro = fatosDoBrief({ cidade: "Estreito, Florianópolis" });
    expect(bairro.cidade).toBe("Florianópolis");
  });

  it("pesquisa escrita pelo agente cita fato e confirma site, sem link", () => {
    const kevin =
      "Kevin, vi a Pit Stop, oficina mecânica em Florianópolis, nota 5,0 com 50 avaliações no Google, mas não achei site de vocês.\n\nÉ isso mesmo, vocês realmente não têm site?";
    expect(kevin).not.toContain(link);
    expect(kevin).not.toContain("concorrente");
    expect(validarMensagemAngulo(kevin, { ...ctx, etapaPesquisa: true }).ok).toBe(true);
  });

  it("confirmou sem site: A dor sem concorrente inventado; B decisão sem risco", () => {
    const a =
      "Quem procura oficina mecânica em Florianópolis no Google e não acha site de vocês não tem como chamar vocês.\n\nHoje cliente novo chega mais por indicação ou pelo Google?";
    expect(a).not.toContain(link);
    expect(a).not.toContain("concorrente");
    expect(validarMensagemAngulo(a, ctx).ok).toBe(true);
    const b =
      "Sei que oferta de site virou mensagem repetida. Por isso não vim vender promessa: montei uma versão com os dados de vocês para você julgar pronta.\n\nVer não custa. Só tem custo se decidir publicar. Posso te mostrar?";
    expect(b).not.toContain(link);
    expect(validarMensagemAngulo(b, ctx).ok).toBe(true);
  });

  it("bloco A e B mandam fato primeiro e link só autorizado", () => {
    for (const variante of ["A", "B"] as const) {
      const bloco = blocoDoAngulo({
        nomeAgente: "Franz",
        estado: { dono_confirmado_em: "x" } as EstadoDesfechoAngulo,
        fatos,
        variante,
      });
      expect(bloco).toContain("FATO REAL PRIMEIRO");
      expect(bloco).toContain("Link só depois de autorização");
      expect(bloco).not.toContain("UMA PORTA");
    }
    const blocoB = blocoDoAngulo({
      nomeAgente: "Franz",
      estado: { confirmou_sem_site_em: "x" } as EstadoDesfechoAngulo,
      fatos,
      variante: "B",
    });
    expect(blocoB).toContain("DECISÃO SEM RISCO");
  });

  it("validador: link sem autorização barra, autorizado passa", () => {
    expect(
      validarMensagemAngulo(`Olha o que montei:\n\n${link}\n\nO que achou?`, {
        ...ctx,
        linkAutorizado: false,
      }).ok,
    ).toBe(false);
    expect(
      validarMensagemAngulo(`Claro:\n\n${link}\n\nO que achou?`, {
        ...ctx,
        linkAutorizado: true,
      }).ok,
    ).toBe(true);
  });

  it("validador: concorrente genérico barra, conferido passa", () => {
    expect(
      validarMensagemAngulo("Concorrente aqui de perto tem site e cliente cai nele.", ctx).ok,
    ).toBe(false);
    const comProva = fatosDoBrief({
      segmento: "oficina mecânica",
      cidade: "Florianópolis",
      avaliacao: "5,0",
      qtd_avaliacoes: "50",
      site_url: link,
      concorrente_conferido: true, concorrente: "Auto Center Sul",
    });
    expect(
      validarMensagemAngulo("A Auto Center Sul, concorrente conferido aqui, tem site no ar.", {
        ...ctx,
        fatos: comProva,
      }).ok,
    ).toBe(true);
  });

  it("mentira segue barrada: nota inventada, link de outro, piso, promessa", () => {
    expect(validarMensagemAngulo("Vocês têm nota 4,9 com 900 avaliações.", ctx).ok).toBe(false);
    expect(
      validarMensagemAngulo("Olha: https://app.seunegociofralib.site/sites/82/outro/", {
        ...ctx,
        linkAutorizado: true,
      }).ok,
    ).toBe(false);
    expect(
      validarMensagemAngulo("Fecho por R$ 300.", { ...ctx, linkJaEnviado: true }).ok,
    ).toBe(false);
    expect(validarMensagemAngulo("Garanto primeiro lugar no Google.", ctx).ok).toBe(false);
  });

  it("recusa despedida sem link; pitch para atendente barra", () => {
    const recusa =
      "Entendido, obrigado pelo retorno. Não te chamo mais por aqui. Tudo de bom para vocês!";
    expect(recusa).not.toContain(link);
    expect(
      validarMensagemAngulo(recusa, { ...ctx, estado: 4, recusou: true, despedida: true }).ok,
    ).toBe(true);
    expect(
      validarMensagemAngulo("Criei um site para o responsável ver.", {
        ...ctx,
        donoConfirmado: false,
      }).ok,
    ).toBe(false);
  });
});
