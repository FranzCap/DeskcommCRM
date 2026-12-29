import { describe, expect, it } from "vitest";

import { escolherHorarioLivre, lerRegrasDeVisita, REGRAS_PADRAO } from "./agenda";

// Segunda-feira 2026-12-28 07:00 em São Paulo (UTC-3) = 10:00Z.
const SEGUNDA_7H = new Date("2026-12-28T10:00:00.000Z");

describe("agenda de visitas do robô", () => {
  it("sem ocupação, marca no primeiro horário da janela respeitando a antecedência", () => {
    const h = escolherHorarioLivre({ agora: SEGUNDA_7H, regras: REGRAS_PADRAO, ocupados: [] });
    // Antecedência de 2h a partir das 7h = 9h de parede = 12:00Z.
    expect(h).toEqual({ inicio: "2026-12-28T12:00:00.000Z", fim: "2026-12-28T13:00:00.000Z" });
  });

  it("respeita o deslocamento ao redor de visita já marcada", () => {
    const h = escolherHorarioLivre({
      agora: SEGUNDA_7H,
      regras: REGRAS_PADRAO,
      ocupados: [{ inicio: "2026-12-28T12:00:00.000Z", fim: "2026-12-28T13:00:00.000Z" }],
    });
    // 9h–10h de parede ocupada + 30 min de folga: próximo é 10:30 de parede.
    expect(h?.inicio).toBe("2026-12-28T13:30:00.000Z");
  });

  it("teto do dia cheio empurra para o dia seguinte", () => {
    const ocupados = [12, 14, 16, 18].map((hora) => ({
      inicio: `2026-12-28T${hora}:00:00.000Z`,
      fim: `2026-12-28T${hora + 1}:00:00.000Z`,
    }));
    const h = escolherHorarioLivre({ agora: SEGUNDA_7H, regras: REGRAS_PADRAO, ocupados });
    expect(h?.inicio.startsWith("2026-12-29")).toBe(true);
  });

  it("domingo fora das regras não recebe visita", () => {
    // Sábado 2026-12-26 17:30 de parede: não cabe mais no sábado, domingo é
    // fora, então cai na segunda 8h de parede.
    const h = escolherHorarioLivre({
      agora: new Date("2026-12-26T20:30:00.000Z"),
      regras: { ...REGRAS_PADRAO, antecedencia_minima_horas: 0 },
      ocupados: [],
    });
    expect(h?.inicio).toBe("2026-12-28T11:00:00.000Z");
  });

  it("sem horário no horizonte, devolve null em vez de inventar", () => {
    const h = escolherHorarioLivre({
      agora: SEGUNDA_7H,
      regras: { ...REGRAS_PADRAO, dias: [0] },
      ocupados: [],
      horizonte_dias: 2,
    });
    expect(h).toBeNull();
  });

  it("regras malformadas caem no padrão", () => {
    expect(lerRegrasDeVisita({ solar: { agenda_visitas: { dias: "seg" } } })).toEqual(
      REGRAS_PADRAO,
    );
    expect(lerRegrasDeVisita(null)).toEqual(REGRAS_PADRAO);
  });

  it("regras salvas são lidas e os dias deduplicados", () => {
    const r = lerRegrasDeVisita({
      solar: { agenda_visitas: { ...REGRAS_PADRAO, dias: [2, 1, 1], teto_por_dia: 2 } },
    });
    expect(r.dias).toEqual([1, 2]);
    expect(r.teto_por_dia).toBe(2);
  });
});
