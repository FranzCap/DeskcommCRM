import { describe, expect, it } from "vitest";

import { limiteDaFaixaDePareamento, limiteDiarioEfetivoDaFila } from "./ritmo-da-esteira-fria";

const DIA = "2026-12-28";
const TEL = "5511999991143"; // Luan (tenant 156), canário cumprido

describe("teto único por telefone (dono, 28/dez/2026)", () => {
  it("número estável (72h+): varia 11–15, nunca repete dois dias seguidos", () => {
    let anterior = -1;
    const vistos = new Set<number>();
    for (let d = 0; d < 60; d++) {
      const data = new Date(Date.UTC(2026, 11, 28 + d)).toISOString().slice(0, 10);
      const limite = limiteDiarioEfetivoDaFila({
        dailyLimitCampanha: 15,
        idadePareamentoHoras: 200,
        chaveNumero: TEL,
        dataISO: data,
      });
      expect(limite).toBeGreaterThanOrEqual(11);
      expect(limite).toBeLessThanOrEqual(15);
      expect(limite).not.toBe(anterior);
      anterior = limite;
      vistos.add(limite);
    }
    expect(vistos.size).toBe(5);
  });

  it("freio de pareamento: 0–24h 2–3, 24–48h 5–6, 48–72h 8–10", () => {
    for (const [idade, min, max] of [
      [1, 2, 3],
      [30, 5, 6],
      [60, 8, 10],
    ] as const) {
      for (let d = 0; d < 30; d++) {
        const data = new Date(Date.UTC(2026, 11, 28 + d)).toISOString().slice(0, 10);
        const limite = limiteDaFaixaDePareamento({
          idadePareamentoHoras: idade,
          chaveNumero: TEL,
          dataISO: data,
        });
        expect(limite).toBeGreaterThanOrEqual(min);
        expect(limite).toBeLessThanOrEqual(max);
      }
    }
  });

  it("teto do dono menor continua teto; maior que 15 corta em 15", () => {
    expect(
      limiteDiarioEfetivoDaFila({
        dailyLimitCampanha: 9,
        idadePareamentoHoras: 200,
        chaveNumero: TEL,
        dataISO: DIA,
      }),
    ).toBe(9);
    expect(
      limiteDiarioEfetivoDaFila({
        dailyLimitCampanha: 30,
        idadePareamentoHoras: 200,
        chaveNumero: TEL,
        dataISO: DIA,
      }),
    ).toBeLessThanOrEqual(15);
  });

  it("sem data de pareamento: faixa estável, não pune como número novo", () => {
    const limite = limiteDiarioEfetivoDaFila({
      dailyLimitCampanha: 15,
      idadePareamentoHoras: null,
      chaveNumero: TEL,
      dataISO: DIA,
    });
    expect(limite).toBeGreaterThanOrEqual(11);
  });

  it("determinístico: mesmo telefone e dia, mesmo limite", () => {
    const input = {
      dailyLimitCampanha: 15,
      idadePareamentoHoras: 200,
      chaveNumero: TEL,
      dataISO: DIA,
    };
    expect(limiteDiarioEfetivoDaFila(input)).toBe(limiteDiarioEfetivoDaFila(input));
  });
});
