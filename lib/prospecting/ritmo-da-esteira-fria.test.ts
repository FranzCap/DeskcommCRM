import { describe, expect, it } from "vitest";

import { PACING_DEFAULTS } from "@/lib/agent-engine/pacing/defaults";
import {
  idadeOperacionalDoNumeroDias,
  limiteDiarioEfetivoDaFila,
  limiteVariadoDoDia,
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

describe("limiteDiarioEfetivoDaFila (teto duro 15, dono 23/dez/2026)", () => {
  const base = { dailyLimitCampanha: 10, tetoDoCanal: 150, knobs: PACING_DEFAULTS };

  it("nunca passa de 15, mesmo com daily_limit 30 e número velho", () => {
    expect(
      limiteDiarioEfetivoDaFila({ ...base, dailyLimitCampanha: 30, idadeDoNumeroDias: 60 }),
    ).toBe(15);
  });

  it("valor menor posto na mão é teto: escala não levanta", () => {
    expect(
      limiteDiarioEfetivoDaFila({ ...base, dailyLimitCampanha: 9, idadeDoNumeroDias: 60 }),
    ).toBe(9);
  });

  it("número novo: escala de aquecimento segura em 5", () => {
    expect(
      limiteDiarioEfetivoDaFila({ ...base, dailyLimitCampanha: 30, idadeDoNumeroDias: 1 }),
    ).toBe(5);
  });

  it("teto do canal menor continua teto", () => {
    expect(
      limiteDiarioEfetivoDaFila({ ...base, dailyLimitCampanha: 30, tetoDoCanal: 7, idadeDoNumeroDias: 60 }),
    ).toBe(7);
  });
});

describe("limiteVariadoDoDia", () => {
  it("varia todo dia, sobe e desce, nunca repete dois dias seguidos", () => {
    for (const tetoBase of [15, 13, 10, 9, 5, 2]) {
      for (const chaveNumero of ["5511999999684", "fralib_tenant_81", "outro-numero"]) {
        let anterior = -1;
        for (let d = 0; d < 60; d++) {
          const data = new Date(Date.UTC(2026, 11, 23 + d)).toISOString().slice(0, 10);
          const limite = limiteVariadoDoDia({ tetoBase, chaveNumero, dataISO: data });
          expect(limite).toBeGreaterThanOrEqual(1);
          expect(limite).toBeLessThanOrEqual(tetoBase);
          expect(limite).not.toBe(anterior);
          anterior = limite;
        }
      }
    }
  });

  it("mesmo número e mesmo dia dão o mesmo limite (determinístico)", () => {
    const input = { tetoBase: 15, chaveNumero: "5511999999684", dataISO: "2026-12-24" };
    expect(limiteVariadoDoDia(input)).toBe(limiteVariadoDoDia(input));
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
