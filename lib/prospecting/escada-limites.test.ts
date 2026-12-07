import { describe, expect, it } from "vitest";
import {
  DEGRAUS_DA_ESCADA,
  avaliarDescida,
  avaliarSubida,
  classificarDia,
  dataDeSaoPaulo,
  degrauDaEscada,
  diaDaSemana,
  somarDias,
  somarDiasDeEnvio,
  taxaFalhaDoDia,
  tetoEfetivoDoPasso,
  type EstadoParaSubida,
  type SaudeDoDia,
  type SinalDeDescida,
} from "./escada-limites";

/**
 * A ESCADA (peça 8) — regras puras, sem banco.
 *
 * O que estes testes provam:
 *  1. a tabela é 5/13/25/50/50, com o 13 da regra como foi passada (não o 12 do `floor`);
 *  2. o direito adquirido nunca desce ninguém (2 fica em 30, 77/82 em 10) e some quando o degrau alcança;
 *  3. o dia é classificado em saudável/neutro/ruim/descartado — e dia sem medição não pune nem premia;
 *  4. a subida exige idade + dias saudáveis + resposta sem despencar + demanda;
 *  5. a descida é imediata nos gatilhos, e a 2ª em 30 dias (ou sessão restrita) volta ao passo 0.
 */

function diaSaudavel(overrides: Partial<SaudeDoDia> = {}): SaudeDoDia {
  return {
    dia: "2026-12-07",
    enviados: 10,
    falhasEntrega: 0,
    stops: 0,
    respostas: 3,
    tetoAtingido: true,
    sessaoCaiu: false,
    semMedicao: false,
    ...overrides,
  };
}

function estadoParaSubida(overrides: Partial<EstadoParaSubida> = {}): EstadoParaSubida {
  return {
    passo: 0,
    diasSaudaveis: 4,
    diasMedidos: 4,
    diasNoTeto: 4,
    idadeDias: 10,
    travaSubidaAte: null,
    travadoManual: false,
    taxaRespostaPassoAtual: 0.3,
    taxaRespostaPassoAnterior: 0.3,
    backlog: false,
    enviadosNoPasso: 20,
    ...overrides,
  };
}

describe("a tabela da escada", () => {
  it("é 5/13/25/50, com o passo 4 no teto operacional de 50", () => {
    expect(DEGRAUS_DA_ESCADA.map((d) => d.teto)).toEqual([5, 13, 25, 50, 50]);
    expect(DEGRAUS_DA_ESCADA.map((d) => d.idadeMinimaDias)).toEqual([0, 4, 8, 15, 31]);
    expect(DEGRAUS_DA_ESCADA.map((d) => d.diasSaudaveisMinimos)).toEqual([4, 4, 7, 16, 0]);
  });

  it("o degrau de 50 da casa vale 13, não 12 — a regra como foi passada (§8.7)", () => {
    expect(degrauDaEscada(1).teto).toBe(13);
  });

  it("passo inválido lança em vez de virar teto silencioso", () => {
    expect(() => degrauDaEscada(5)).toThrow("passo da escada inválido: 5");
  });

  it("o direito adquirido nunca desce ninguém e some quando o degrau alcança", () => {
    // Tenant 2: passo 2 com 30; no passo 3 o degrau (50) já passa dos 30.
    expect(tetoEfetivoDoPasso(2, 30)).toBe(30);
    expect(tetoEfetivoDoPasso(3, 30)).toBe(50);
    // 77 e 82: passo 0 com 10; no passo 1 o degrau (13) já passa dos 10.
    expect(tetoEfetivoDoPasso(0, 10)).toBe(10);
    expect(tetoEfetivoDoPasso(1, 10)).toBe(13);
    // Sem direito adquirido, vale a tabela pura.
    expect(tetoEfetivoDoPasso(0, null)).toBe(5);
    expect(tetoEfetivoDoPasso(4, null)).toBe(50);
  });
});

describe("a saúde de um dia", () => {
  it("dia com envio, sem falha e sem STOP é saudável", () => {
    expect(classificarDia(diaSaudavel())).toBe("saudavel");
  });

  it("menos de 5 tentativas não mede taxa — e o dia ainda pode ser saudável", () => {
    const dia = diaSaudavel({ enviados: 2, falhasEntrega: 1 });
    expect(taxaFalhaDoDia(dia)).toBeNull();
    expect(classificarDia(dia)).toBe("saudavel");
  });

  it("falha entre 5% e 20% é neutra: zera os dias saudáveis sem descer", () => {
    // 1 falha em 10 tentativas = 10%: reprovou a checagem, não é gatilho de descida.
    expect(classificarDia(diaSaudavel({ enviados: 9, falhasEntrega: 1 }))).toBe("neutro");
  });

  it("falha acima de 20% com volume mínimo é ruim", () => {
    expect(classificarDia(diaSaudavel({ enviados: 7, falhasEntrega: 3 }))).toBe("ruim");
  });

  it("falha acima de 20% sem volume mínimo não é ruim — 1 em 2 não diz nada", () => {
    const dia = diaSaudavel({ enviados: 1, falhasEntrega: 1 });
    expect(taxaFalhaDoDia(dia)).toBeNull();
    expect(classificarDia(dia)).toBe("saudavel");
  });

  it("2+ STOPs num dia é ruim mesmo sem envio — STOP é resposta a envio anterior", () => {
    expect(classificarDia(diaSaudavel({ enviados: 0, falhasEntrega: 0, stops: 2 }))).toBe("ruim");
  });

  it("1 STOP no dia não reprova a subida", () => {
    expect(classificarDia(diaSaudavel({ stops: 1 }))).toBe("saudavel");
  });

  it("dia sem envio é descartado — sem envio não há o que medir", () => {
    expect(classificarDia(diaSaudavel({ enviados: 0, falhasEntrega: 0 }))).toBe("descartado");
  });

  it("dia com a sessão caída é descartado, não punido", () => {
    expect(classificarDia(diaSaudavel({ sessaoCaiu: true }))).toBe("descartado");
  });

  it("dia sem medição (fila parada, LLM fora) é descartado", () => {
    expect(
      classificarDia(diaSaudavel({ semMedicao: true, motivoSemMedicao: "llm_fora_do_ar" })),
    ).toBe("descartado");
  });
});

describe("a subida", () => {
  it("sobe quando idade, dias saudáveis e demanda passam", () => {
    expect(avaliarSubida(estadoParaSubida(), "2026-12-07")).toEqual({ pode: true, motivos: [] });
  });

  it("não sobe sem a idade mínima do próximo passo", () => {
    const r = avaliarSubida(estadoParaSubida({ idadeDias: 2 }), "2026-12-07");
    expect(r.pode).toBe(false);
    expect(r.motivos).toContain("idade_2_menor_que_4_dias");
  });

  it("sem number_activated_at a idade é 0 — o mais conservador", () => {
    const r = avaliarSubida(estadoParaSubida({ idadeDias: null }), "2026-12-07");
    expect(r.pode).toBe(false);
    expect(r.motivos).toContain("idade_0_menor_que_4_dias");
  });

  it("não sobe sem os dias saudáveis mínimos do passo", () => {
    const r = avaliarSubida(estadoParaSubida({ diasSaudaveis: 3 }), "2026-12-07");
    expect(r.pode).toBe(false);
    expect(r.motivos).toContain("dias_saudaveis_3_menor_que_4");
  });

  it("não sobe com a subida travada (descida recente)", () => {
    const r = avaliarSubida(estadoParaSubida({ travaSubidaAte: "2026-12-10" }), "2026-12-07");
    expect(r.pode).toBe(false);
    expect(r.motivos).toContain("subida_travada_ate_2026-12-10");
  });

  it("a trava vence no dia seguinte ao fim dela", () => {
    const r = avaliarSubida(estadoParaSubida({ travaSubidaAte: "2026-12-06" }), "2026-12-07");
    expect(r.pode).toBe(true);
  });

  it("não sobe com o passo fixado manualmente — a decisão do dono sobrepõe a escada", () => {
    const r = avaliarSubida(estadoParaSubida({ travadoManual: true }), "2026-12-07");
    expect(r.pode).toBe(false);
    expect(r.motivos).toContain("passo_fixado_manualmente");
  });

  it("não sobe do passo 4 — já é o topo", () => {
    const r = avaliarSubida(estadoParaSubida({ passo: 4 }), "2026-12-07");
    expect(r.pode).toBe(false);
    expect(r.motivos).toContain("passo_maximo");
  });

  it("não sobe quando a resposta caiu mais da metade em relação ao passo anterior", () => {
    const r = avaliarSubida(
      estadoParaSubida({ taxaRespostaPassoAtual: 0.1, taxaRespostaPassoAnterior: 0.3 }),
      "2026-12-07",
    );
    expect(r.pode).toBe(false);
    expect(r.motivos).toContain("resposta_caiu_mais_da_metade");
  });

  it("sem histórico de resposta não reprova — nicho com resposta baixa não fica preso", () => {
    const r = avaliarSubida(
      estadoParaSubida({ taxaRespostaPassoAtual: 0.05, taxaRespostaPassoAnterior: null }),
      "2026-12-07",
    );
    expect(r.pode).toBe(true);
  });

  it("não sobe sem demanda: teto nunca atingido e fila vazia", () => {
    const r = avaliarSubida(
      estadoParaSubida({ diasNoTeto: 0, backlog: false }),
      "2026-12-07",
    );
    expect(r.pode).toBe(false);
    expect(r.motivos).toContain("sem_demanda");
  });

  it("backlog com envio no passo é demanda — mesmo sem bater o teto todo dia", () => {
    const r = avaliarSubida(
      estadoParaSubida({ diasNoTeto: 0, backlog: true }),
      "2026-12-07",
    );
    expect(r.pode).toBe(true);
  });

  it("backlog sem nenhum envio no passo não é demanda", () => {
    const r = avaliarSubida(
      estadoParaSubida({ diasNoTeto: 0, backlog: true, enviadosNoPasso: 0 }),
      "2026-12-07",
    );
    expect(r.pode).toBe(false);
    expect(r.motivos).toContain("sem_demanda");
  });
});

describe("a descida", () => {
  function sinal(overrides: Partial<SinalDeDescida> = {}): SinalDeDescida {
    return {
      taxaFalhaHoje: null,
      stopsHoje: 0,
      stopsNaSemana: 0,
      sessaoRestrita: false,
      descidasUltimos30Dias: 0,
      ...overrides,
    };
  }

  it("dia saudável não desce", () => {
    expect(avaliarDescida(sinal({ taxaFalhaHoje: 0.02 }))).toEqual({
      descer: false,
      paraPassoZero: false,
      motivo: null,
    });
  });

  it("falha acima de 20% desce 1 passo", () => {
    expect(avaliarDescida(sinal({ taxaFalhaHoje: 0.3 }))).toEqual({
      descer: true,
      paraPassoZero: false,
      motivo: "falha_entrega_maior_20_porcento",
    });
  });

  it("falha sem volume mínimo não desce (taxa nula)", () => {
    expect(avaliarDescida(sinal({ taxaFalhaHoje: null }))).toEqual({
      descer: false,
      paraPassoZero: false,
      motivo: null,
    });
  });

  it("2+ STOPs no dia desce 1 passo", () => {
    expect(avaliarDescida(sinal({ stopsHoje: 2 }))).toEqual({
      descer: true,
      paraPassoZero: false,
      motivo: "stops_2_mais_no_dia",
    });
  });

  it("3+ STOPs na semana desce 1 passo", () => {
    expect(avaliarDescida(sinal({ stopsNaSemana: 3 }))).toEqual({
      descer: true,
      paraPassoZero: false,
      motivo: "stops_3_mais_na_semana",
    });
  });

  it("sessão restrita volta ao passo 0", () => {
    expect(avaliarDescida(sinal({ sessaoRestrita: true }))).toEqual({
      descer: true,
      paraPassoZero: true,
      motivo: "sessao_restrita",
    });
  });

  it("a 2ª descida em 30 dias volta ao passo 0", () => {
    expect(avaliarDescida(sinal({ taxaFalhaHoje: 0.3, descidasUltimos30Dias: 1 }))).toEqual({
      descer: true,
      paraPassoZero: true,
      motivo: "falha_entrega_maior_20_porcento",
    });
  });
});

describe("as datas da escada", () => {
  it("dataDeSaoPaulo usa o fuso da janela, não o UTC", () => {
    // 2026-12-07 02:00 UTC ainda é 2026-12-06 23:00 em São Paulo.
    expect(dataDeSaoPaulo(new Date("2026-12-07T02:00:00Z"))).toBe("2026-12-06");
    expect(dataDeSaoPaulo(new Date("2026-12-07T13:00:00Z"))).toBe("2026-12-07");
  });

  it("somarDiasDeEnvio pula o domingo", () => {
    // 2026-12-05 é sábado; +1 dia de envio cai na segunda, não no domingo.
    expect(diaDaSemana("2026-12-05")).toBe(6);
    expect(somarDiasDeEnvio("2026-12-05", 1)).toBe("2026-12-07");
    expect(somarDias("2026-12-05", 1)).toBe("2026-12-06");
    // 7 dias de envio a partir de segunda (07/dez) caem na terça seguinte (15/dez).
    expect(somarDiasDeEnvio("2026-12-07", 7)).toBe("2026-12-15");
  });
});
