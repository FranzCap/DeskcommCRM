import { describe, expect, it } from "vitest";

import {
  ACOES_DO_AGENTE,
  lerPermissoes,
  permissoesDoJeito,
  permissoesSchema,
  podeAgir,
  serializarPermissoes,
} from "./permissoes";

describe("permissões do agente solar", () => {
  it("sem configuração salva, cai no jeito padrão completo", () => {
    const p = lerPermissoes(null);
    expect(p.jeito).toBe("ate_envio_proposta");
    for (const acao of ACOES_DO_AGENTE) expect(p.acoes[acao.id]).toBeTruthy();
    expect(p.acoes.montar_proposta_isales).toBe("sozinho");
    expect(p.acoes.subir_financiamento).toBe("pergunta");
  });

  it("só qualifica: proposta, preço e financiamento são proibidos", () => {
    const acoes = permissoesDoJeito("so_qualifica");
    expect(acoes.qualificar).toBe("sozinho");
    expect(acoes.enviar_prints_proposta).toBe("nao_pode");
    expect(acoes.falar_preco_parcela).toBe("nao_pode");
    expect(acoes.subir_financiamento).toBe("nao_pode");
  });

  it("até o financiamento: o robô vai sozinho nas 11 ações", () => {
    const acoes = permissoesDoJeito("ate_financiamento");
    for (const acao of ACOES_DO_AGENTE) expect(acoes[acao.id]).toBe("sozinho");
  });

  it("lê de settings.solar.permissoes e respeita o ajuste manual", () => {
    const p = lerPermissoes({
      solar: {
        permissoes: {
          jeito: null,
          acoes: { follow_up: "nao_pode" },
          limite_desconto_percentual: 5,
        },
      },
    });
    expect(p.jeito).toBeNull();
    expect(p.acoes.follow_up).toBe("nao_pode");
    expect(p.acoes.responder_lead).toBe("sozinho");
    expect(p.limite_desconto_percentual).toBe(5);
  });

  it("valor inválido vira pergunta antes, nunca sozinho", () => {
    const p = lerPermissoes({
      solar: { permissoes: { acoes: { subir_financiamento: "sempre" } } },
    });
    expect(p.acoes.subir_financiamento).toBe("pergunta");
  });

  it("desconto acima do limite rebaixa sozinho para pergunta", () => {
    const p = lerPermissoes({
      solar: {
        permissoes: {
          jeito: "ate_financiamento",
          acoes: permissoesDoJeito("ate_financiamento"),
          limite_desconto_percentual: 5,
        },
      },
    });
    expect(podeAgir(p, "desconto_ate_limite", { desconto_percentual: 5 })).toBe("sozinho");
    expect(podeAgir(p, "desconto_ate_limite", { desconto_percentual: 8 })).toBe("pergunta");
    expect(podeAgir(p, "desconto_ate_limite")).toBe("pergunta");
  });

  it("o que a tela grava passa no schema e volta igual na leitura", () => {
    const p = lerPermissoes({ solar: { permissoes: { jeito: "so_qualifica" } } });
    const gravado = serializarPermissoes(p);
    expect(permissoesSchema.safeParse(gravado).success).toBe(true);
    expect(lerPermissoes({ solar: { permissoes: gravado } })).toEqual(p);
  });
});
