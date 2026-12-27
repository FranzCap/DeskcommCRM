import { describe, it, expect } from "vitest";
import {
  aberturaSdr,
  blocoDoAngulo,
  fatosDoBrief,
  mensagemSeguraAngulo,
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
  it("abertura cita nome, serviço, cidade, nota e reviews antes de site", () => {
    const abertura = aberturaSdr("Pit Stop", null, null, fatos);
    expect(abertura).toContain("Pit Stop");
    expect(abertura).toContain("oficina mecânica");
    expect(abertura).toContain("Florianópolis");
    expect(abertura).toContain("nota 5,0 com 50 avaliações");
    expect(abertura).not.toContain(link);
    expect(abertura.toLowerCase()).not.toContain("site");
    expect(tiposFatoCitados(abertura, "Pit Stop", fatos)).toEqual(
      expect.arrayContaining(["nome", "segmento", "cidade", "nota", "reviews"]),
    );
  });

  it("UF solta não vira cidade; indicado também cita fato", () => {
    const fatosUf = fatosDoBrief({ segmento: "clínica odontológica", cidade: "MT", avaliacao: "4,9", qtd_avaliacoes: "80" });
    expect(fatosUf.cidade).toBeNull();
    const abertura = aberturaSdr("IMO Odonto", "Maria", null, fatosUf);
    expect(abertura).toContain("Maria me passou seu contato");
    expect(abertura).toContain("nota 4,9 com 80 avaliações");
    expect(abertura).not.toContain(" em MT");
    const bairro = fatosDoBrief({ cidade: "Estreito, Florianópolis" });
    expect(bairro.cidade).toBe("Florianópolis");
  });

  it("segura do dono com nome cita fato e confirma site, sem link", () => {
    const kevin = mensagemSeguraAngulo({
      nomeAgente: "Franz",
      estado: { dono_nome: "Kevin", dono_confirmado_em: "x" } as EstadoDesfechoAngulo,
      fatos,
    });
    expect(kevin).toContain("nota 5,0");
    expect(kevin).not.toContain(link);
    expect(kevin).not.toContain("concorrente");
  });

  it("confirmou sem site: A dor sem concorrente inventado; B decisão sem risco", () => {
    const a = mensagemSeguraAngulo({
      nomeAgente: "Franz",
      estado: { confirmou_sem_site_em: "x" } as EstadoDesfechoAngulo,
      fatos,
      variante: "A",
    });
    expect(a).not.toContain(link);
    expect(a).not.toContain("concorrente");
    const b = mensagemSeguraAngulo({
      nomeAgente: "Franz",
      estado: { confirmou_sem_site_em: "x" } as EstadoDesfechoAngulo,
      fatos,
      variante: "B",
    });
    expect(b).toContain("Ver não custa");
    expect(b).toContain("Só tem custo se decidir publicar");
    expect(b).toContain("Posso te mostrar?");
    expect(b).not.toContain(link);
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
    const recusa = mensagemSeguraAngulo({
      nomeAgente: "Franz",
      estado: { recusou_em: "x" } as EstadoDesfechoAngulo,
      fatos,
    });
    expect(recusa).not.toContain(link);
    expect(
      validarMensagemAngulo("Criei um site para o responsável ver.", {
        ...ctx,
        donoConfirmado: false,
      }).ok,
    ).toBe(false);
  });
});
