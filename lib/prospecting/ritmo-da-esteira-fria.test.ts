import { describe, expect, it } from "vitest";

import { PACING_DEFAULTS } from "@/lib/agent-engine/pacing/defaults";
import {
  idadeOperacionalDoNumeroDias,
  limiteDiarioEfetivoDaFila,
  pisoDiarioDaEscalaFria,
  tetoDiarioDaEsteiraFria,
} from "./ritmo-da-esteira-fria";

describe("escala fria (warmupDailyCaps/4)", () => {
  it("degraus: 0-3d=5, 4-7d=13, 8-14d=25, 15-30d=50, 31+=sem teto", () => {
    expect(tetoDiarioDaEsteiraFria(PACING_DEFAULTS, 0)).toBe(5);
    expect(tetoDiarioDaEsteiraFria(PACING_DEFAULTS, 3)).toBe(5);
    expect(tetoDiarioDaEsteiraFria(PACING_DEFAULTS, 4)).toBe(12);
    expect(tetoDiarioDaEsteiraFria(PACING_DEFAULTS, 8)).toBe(25);
    expect(tetoDiarioDaEsteiraFria(PACING_DEFAULTS, 15)).toBe(50);
    expect(tetoDiarioDaEsteiraFria(PACING_DEFAULTS, 31)).toBeNull();
  });

  it("piso depois do warm-up é o maior degrau finito, não desaba", () => {
    expect(pisoDiarioDaEscalaFria(PACING_DEFAULTS, 40)).toBe(50);
  });
});

describe("limiteDiarioEfetivoDaFila", () => {
  const base = { dailyLimitCampanha: 10, tetoDoCanal: 150, knobs: PACING_DEFAULTS };

  it("número de 10 dias: escala (25) vence o daily_limit cravado em 10", () => {
    expect(limiteDiarioEfetivoDaFila({ ...base, idadeDoNumeroDias: 10 })).toBe(25);
  });

  it("número novo: daily_limit maior que a escala continua valendo (não rebaixa)", () => {
    expect(limiteDiarioEfetivoDaFila({ ...base, idadeDoNumeroDias: 1 })).toBe(10);
  });

  it("valor posto na mão acima da escala continua valendo", () => {
    expect(
      limiteDiarioEfetivoDaFila({ ...base, dailyLimitCampanha: 30, idadeDoNumeroDias: 5 }),
    ).toBe(30);
  });

  it("teto do canal continua teto", () => {
    expect(
      limiteDiarioEfetivoDaFila({ ...base, tetoDoCanal: 20, idadeDoNumeroDias: 20 }),
    ).toBe(20);
  });

  it("depois do warm-up o piso segura em 50, sem voltar para 10", () => {
    expect(limiteDiarioEfetivoDaFila({ ...base, idadeDoNumeroDias: 60 })).toBe(50);
  });
});

describe("idadeOperacionalDoNumeroDias", () => {
  const agora = new Date("2026-12-14T21:00:00Z");

  it("provisionado dias antes do QR: idade conta do primeiro envio, não do cadastro", () => {
    // Caso medido em produção (14/dez/2026): ativado 03/dez no
    // provisionamento, primeiro envio da fila 11/dez. Pela ativação seriam
    // 11 dias (piso 25); a operação tem 3 dias (piso 5).
    const idade = idadeOperacionalDoNumeroDias({
      numberActivatedAt: new Date("2026-12-03T20:35:16Z"),
      primeiroEnvioDaFila: new Date("2026-12-11T17:22:11Z"),
      agora,
    });
    expect(idade).toBe(3);
    expect(pisoDiarioDaEscalaFria(PACING_DEFAULTS, idade)).toBe(5);
  });

  it("número que já operava quando foi ativado: vale a data mais recente", () => {
    expect(
      idadeOperacionalDoNumeroDias({
        numberActivatedAt: new Date("2026-12-04T20:55:50Z"),
        primeiroEnvioDaFila: new Date("2026-12-05T16:45:25Z"),
        agora,
      }),
    ).toBe(9);
  });

  it("sem envio da fila ainda: operação fria não começou, idade 0", () => {
    expect(
      idadeOperacionalDoNumeroDias({
        numberActivatedAt: new Date("2026-11-01T00:00:00Z"),
        primeiroEnvioDaFila: null,
        agora,
      }),
    ).toBe(0);
  });

  it("sem ativação registrada: idade conta do primeiro envio", () => {
    expect(
      idadeOperacionalDoNumeroDias({
        numberActivatedAt: null,
        primeiroEnvioDaFila: new Date("2026-12-06T21:00:00Z"),
        agora,
      }),
    ).toBe(8);
  });

  it("data no futuro clampa em 0", () => {
    expect(
      idadeOperacionalDoNumeroDias({
        numberActivatedAt: new Date("2027-01-01T00:00:00Z"),
        primeiroEnvioDaFila: new Date("2026-12-14T20:00:00Z"),
        agora,
      }),
    ).toBe(0);
  });
});
