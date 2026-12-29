import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { PACING_DEFAULTS } from "@/lib/agent-engine/pacing/defaults";
import {
  limiteDiarioEfetivoDaFila,
  proximoEnvioDaEsteiraFria,
} from "@/lib/prospecting/ritmo-da-esteira-fria";

/**
 * A ESTEIRA FRIA NÃO PODE USAR O RITMO DA ESTEIRA DE RESPOSTA.
 *
 * ## As duas metades, e QUAL delas falhava antes deste conserto
 *
 * (a régua: num teste que cobre duas pontas, diga qual falha hoje — se nenhuma
 * falha, o teste não vigia defeito nenhum)
 *
 *   1. TETO DIÁRIO — falhava. O worker usava só `daily_limit` da campanha e um
 *      teto global de 50, e o warm-up do motor da casa começa em **20 no
 *      primeiro dia**. Um número conectado hoje podia disparar 20 PRIMEIRAS
 *      abordagens hoje.
 *   2. JITTER — falhava. `next_send_at = now() + N minutos`, exato, sempre o
 *      mesmo número de milissegundos. Cadência perfeitamente regular é
 *      assinatura de robô, e é o padrão que a detecção de automação procura.
 *
 * As duas estavam abertas; nenhuma passava "de graça".
 *
 * ## Por que o número é derivado, e não escolhido
 *
 * A doutrina já fixa a proporção entre as esteiras no eixo do TEMPO (resposta
 * 1,2s, campanha 5s ≈ 4×). Este módulo aplica a mesma proporção ao eixo do
 * VOLUME. Uma tabela nova de degraus seria um segundo lugar para ajustar, e
 * quem ajustasse os knobs do canal não saberia dela.
 */

const RAIZ = path.resolve(__dirname, "../..");

describe("o teto diário da esteira fria", () => {
  const base = { dailyLimitCampanha: 15, chaveNumero: "5511999991143", dataISO: "2026-12-28" };

  it("pareamento novo sobe gradual: 0–24h 2–3, 24–48h 5–6, 48–72h 8–10", () => {
    expect(limiteDiarioEfetivoDaFila({ ...base, idadePareamentoHoras: 1 })).toBeGreaterThanOrEqual(2);
    expect(limiteDiarioEfetivoDaFila({ ...base, idadePareamentoHoras: 1 })).toBeLessThanOrEqual(3);
    expect(limiteDiarioEfetivoDaFila({ ...base, idadePareamentoHoras: 30 })).toBeGreaterThanOrEqual(5);
    expect(limiteDiarioEfetivoDaFila({ ...base, idadePareamentoHoras: 30 })).toBeLessThanOrEqual(6);
    expect(limiteDiarioEfetivoDaFila({ ...base, idadePareamentoHoras: 60 })).toBeGreaterThanOrEqual(8);
    expect(limiteDiarioEfetivoDaFila({ ...base, idadePareamentoHoras: 60 })).toBeLessThanOrEqual(10);
  });

  it("número estável varia 11–15, nunca igual dois dias seguidos", () => {
    const dias = ["2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01"];
    const limites = dias.map((dataISO) =>
      limiteDiarioEfetivoDaFila({ ...base, dataISO, idadePareamentoHoras: 200 }),
    );
    for (const limite of limites) {
      expect(limite).toBeGreaterThanOrEqual(11);
      expect(limite).toBeLessThanOrEqual(15);
    }
    for (let i = 1; i < limites.length; i++) expect(limites[i]).not.toBe(limites[i - 1]);
  });

  it("teto do dono menor continua teto; maior é cortado em 15", () => {
    expect(
      limiteDiarioEfetivoDaFila({ ...base, dailyLimitCampanha: 4, idadePareamentoHoras: 200 }),
    ).toBe(4);
    expect(
      limiteDiarioEfetivoDaFila({ ...base, dailyLimitCampanha: 50, idadePareamentoHoras: 200 }),
    ).toBeLessThanOrEqual(15);
  });
});

describe("o intervalo entre abordagens varia", () => {
  const agora = new Date("2026-09-19T12:00:00Z");

  it("soma jitter ao intervalo — a cadência exata é assinatura de robô", () => {
    const semJitter = agora.getTime() + 5 * 60_000;
    // `Math.random` devolve [0,1), então o topo PRÁTICO é 0,999… — e a fórmula
    // da casa (`floor(rng * (max+1))`) chega exatamente a `jitterMaxMs` ali.
    // Passar `() => 1` testaria um valor que o rng real nunca produz, e foi o
    // que eu fiz na primeira versão: o teste reprovou o código certo.
    const comMaximo = proximoEnvioDaEsteiraFria(agora, 5, PACING_DEFAULTS, () => 0.999999);
    expect(comMaximo.getTime()).toBe(semJitter + PACING_DEFAULTS.jitterMaxMs);

    // E o piso: rng no mínimo é o intervalo cru, nunca menos.
    const comMinimo = proximoEnvioDaEsteiraFria(agora, 5, PACING_DEFAULTS, () => 0);
    expect(comMinimo.getTime()).toBe(semJitter);
  });

  it("o jitter só ATRASA — adiantar furaria o intervalo mínimo do operador", () => {
    const base = agora.getTime() + 5 * 60_000;
    for (const r of [0, 0.5, 0.999999]) {
      const t = proximoEnvioDaEsteiraFria(agora, 5, PACING_DEFAULTS, () => r).getTime();
      expect(t).toBeGreaterThanOrEqual(base);
      expect(t).toBeLessThanOrEqual(base + PACING_DEFAULTS.jitterMaxMs);
    }
  });

  it("dois agendamentos seguidos não caem no mesmo milissegundo", () => {
    // Com rng real. Se alguém trocar o jitter por uma constante, isto reprova.
    const amostras = new Set(
      Array.from({ length: 40 }, () =>
        proximoEnvioDaEsteiraFria(agora, 5, PACING_DEFAULTS).getTime(),
      ),
    );
    expect(amostras.size).toBeGreaterThan(1);
  });
});

describe("o worker usa os dois — módulo perfeito e desligado não conserta nada", () => {
  const worker = fs.readFileSync(path.join(RAIZ, "lib/prospecting/worker.ts"), "utf8");

  it("consulta o teto único antes de enviar", () => {
    expect(worker).toMatch(/limiteDiarioEfetivoDaFila\(/);
    expect(worker).toMatch(/count\.total >= limiteDoDia/);
  });

  it("agenda o próximo envio COM jitter, e não mais com o intervalo cru", () => {
    expect(worker).toMatch(/proximoEnvioDaEsteiraFria\(/);
    expect(
      worker.includes("next_send_at=now()+($3::int*interval '1 minute')"),
      "o agendamento voltou a ser exato, sem jitter",
    ).toBe(false);
  });
});
