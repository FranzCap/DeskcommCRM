import { describe, expect, it } from "vitest";

import { inicioDoDiaNoFuso, montarPainel, somarValorEmNegociacao } from "./kpi";

const zero = {
  leads_hoje: 0,
  em_conversa: 0,
  propostas_apresentadas: 0,
  financiamentos_aprovados: 0,
  valor_em_negociacao_cents: 0,
  total_de_leads: 0,
  whatsapp_conectado: false,
  decisoes_pendentes: 0,
};

describe("painel KPI solar", () => {
  it("sem WhatsApp, o próximo passo é conectar — e os números são zero", () => {
    const p = montarPainel(zero);
    expect(p.leads_hoje).toBe(0);
    expect(p.proximo_passo.tipo).toBe("conectar_whatsapp");
    expect(p.proximo_passo.href).toBe("/app/connections");
  });

  it("conectado e sem lead, explica de onde o lead vem", () => {
    const p = montarPainel({ ...zero, whatsapp_conectado: true });
    expect(p.proximo_passo.tipo).toBe("trazer_leads");
    expect(p.proximo_passo.texto).toContain("anúncio");
  });

  it("decisão pendente vem antes da fila", () => {
    const p = montarPainel({
      ...zero,
      whatsapp_conectado: true,
      total_de_leads: 10,
      decisoes_pendentes: 2,
    });
    expect(p.proximo_passo.tipo).toBe("decidir");
    expect(p.proximo_passo.href).toBe("/app/solar/decisoes");
  });

  it("valor em negociação soma só lead aberto", () => {
    expect(
      somarValorEmNegociacao([
        { status: "open", value_cents: 100_00 },
        { status: "won", value_cents: 999_00 },
        { status: "lost", value_cents: 999_00 },
        { status: "open", value_cents: null },
        { status: "open", value_cents: 50_00 },
      ]),
    ).toBe(150_00);
  });

  it("início do dia respeita o fuso da empresa", () => {
    // 2026-12-28 21:38 em São Paulo = 2026-12-29 00:38Z. O dia da empresa
    // começou às 03:00Z do dia 28.
    expect(inicioDoDiaNoFuso(new Date("2026-12-29T00:38:00.000Z"), "America/Sao_Paulo")).toBe(
      "2026-12-28T03:00:00.000Z",
    );
    expect(inicioDoDiaNoFuso(new Date("2026-12-29T00:38:00.000Z"), "UTC")).toBe(
      "2026-12-29T00:00:00.000Z",
    );
  });
});
