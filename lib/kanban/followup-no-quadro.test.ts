import { describe, expect, it } from "vitest";

import type { Lead } from "@/lib/types/leads";
import {
  anexarFollowUpAosNegocios,
  formatarDataDoFollowUp,
  type LinhaDoFollowUpNoQuadro,
} from "./followup-no-quadro";

function negocio(id: string, stageId = "e1"): Lead {
  return { id, stage_id: stageId } as Lead;
}

describe("anexarFollowUpAosNegocios — o selo de follow-up no quadro (parte C, item 3)", () => {
  it("anexa o follow-up pendente ao lead certo, e só a ele", () => {
    const leads = [negocio("n1"), negocio("n2")];
    const linhas: LinhaDoFollowUpNoQuadro[] = [
      { lead_id: "n1", next_send_at: "2026-12-09T13:00:00Z", finalidade: "followup" },
    ];

    const saida = anexarFollowUpAosNegocios(leads, linhas);

    expect(saida[0]?.followup_pendente).toEqual({
      next_send_at: "2026-12-09T13:00:00Z",
      finalidade: "followup",
    });
    expect(saida[1]).toBe(leads[1]);
    expect("followup_pendente" in (saida[1] ?? {})).toBe(false);
  });

  it("sem linha, os leads passam intactos — o payload não engorda", () => {
    const leads = [negocio("n1")];

    expect(anexarFollowUpAosNegocios(leads, [])).toBe(leads);
  });

  it("com mais de um pendente, vale o mais próximo", () => {
    const linhas: LinhaDoFollowUpNoQuadro[] = [
      { lead_id: "n1", next_send_at: "2026-12-11T13:00:00Z", finalidade: "followup" },
      { lead_id: "n1", next_send_at: "2026-12-09T13:00:00Z", finalidade: "followup" },
    ];

    const saida = anexarFollowUpAosNegocios([negocio("n1")], linhas);

    expect(saida[0]?.followup_pendente?.next_send_at).toBe("2026-12-09T13:00:00Z");
  });

  it("ignora o que não é follow-up agendado: outra finalidade, sem data, sem lead", () => {
    const linhas: LinhaDoFollowUpNoQuadro[] = [
      { lead_id: "n1", next_send_at: "2026-12-09T13:00:00Z", finalidade: "abordagem_inicial" },
      { lead_id: "n1", next_send_at: null, finalidade: "followup" },
      { lead_id: null, next_send_at: "2026-12-09T13:00:00Z", finalidade: "followup" },
    ];

    const saida = anexarFollowUpAosNegocios([negocio("n1")], linhas);

    expect(saida[0]).toBeDefined();
    expect("followup_pendente" in (saida[0] ?? {})).toBe(false);
  });

  it("follow-up vencido continua pendente — o atraso não esconde o selo", () => {
    const linhas: LinhaDoFollowUpNoQuadro[] = [
      { lead_id: "n1", next_send_at: "2026-12-01T13:00:00Z", finalidade: "followup" },
    ];

    const saida = anexarFollowUpAosNegocios([negocio("n1")], linhas);

    expect(saida[0]?.followup_pendente?.next_send_at).toBe("2026-12-01T13:00:00Z");
  });

  it("o selo NUNCA cria estágio: stage_id e o resto do lead saem idênticos", () => {
    const antes = negocio("n1", "estagio-original");
    const linhas: LinhaDoFollowUpNoQuadro[] = [
      { lead_id: "n1", next_send_at: "2026-12-09T13:00:00Z", finalidade: "followup" },
    ];

    const [depois] = anexarFollowUpAosNegocios([antes], linhas);

    expect(depois?.stage_id).toBe("estagio-original");
    const { followup_pendente: _selo, ...resto } = depois as Lead & {
      followup_pendente?: unknown;
    };
    expect(resto).toEqual(antes);
  });

  it("lead fora do quadro não ganha selo nem entra na resposta", () => {
    const linhas: LinhaDoFollowUpNoQuadro[] = [
      { lead_id: "n-fora", next_send_at: "2026-12-09T13:00:00Z", finalidade: "followup" },
    ];

    const saida = anexarFollowUpAosNegocios([negocio("n1")], linhas);

    expect(saida).toHaveLength(1);
    expect("followup_pendente" in (saida[0] ?? {})).toBe(false);
  });
});

describe("formatarDataDoFollowUp", () => {
  it("dia/mês no fuso de São Paulo", () => {
    // 09/dez 10h em SP = 13h UTC.
    expect(formatarDataDoFollowUp("2026-12-09T13:00:00Z", "pt-BR")).toBe("09/12");
  });

  it("madrugada em UTC ainda é o dia anterior em SP", () => {
    // 09/dez 01h UTC = 08/dez 22h em SP.
    expect(formatarDataDoFollowUp("2026-12-09T01:00:00Z", "pt-BR")).toBe("08/12");
  });

  it("ISO inválido volta como veio, sem inventar data", () => {
    expect(formatarDataDoFollowUp("quando-der", "pt-BR")).toBe("quando-der");
  });

  it("a data segue a etiqueta que recebe — espanhol não vira português", () => {
    // O espanhol não zera o dia ("9/12") e o português zera ("09/12"):
    // a diferença prova que a etiqueta atravessa a função e a saída segue
    // a convenção do idioma de quem lê (o guarda de i18n prova que nada
    // mais fixa "pt-BR" fora da camada).
    expect(formatarDataDoFollowUp("2026-12-09T13:00:00Z", "es")).toBe("9/12");
  });
});
