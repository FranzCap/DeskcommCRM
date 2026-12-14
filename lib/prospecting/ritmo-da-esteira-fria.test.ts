import { describe, expect, it } from "vitest";

import { PACING_DEFAULTS } from "@/lib/agent-engine/pacing/defaults";
import {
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
