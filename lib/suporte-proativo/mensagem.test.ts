import { describe, expect, it } from "vitest";

import { formatarProximaTentativa, montarBriefDoAviso, type ItemDaOutbox } from "./mensagem";

function item(overrides: Partial<ItemDaOutbox> = {}): ItemDaOutbox {
  return {
    id: "outbox-1",
    organization_id: "org-1",
    tenant_id: 89,
    external_id: "fralib_lead_x_falha_j1",
    kind: "site_generation_failed",
    lead_id: "lead-1",
    lead_nome: "Academia Estilo do Corpo - Santos",
    telefone_tenant: "5513991159091",
    erro_tipo: "modelo_fora_do_ar",
    erro_codigo: "FRALIB_LLM_SERVER_ERROR",
    mensagem_amigavel: "O modelo estava fora do ar.",
    proxima_tentativa_em: "2026-12-03T18:00:00-03:00",
    status: "pending",
    tentativas: 0,
    created_at: "2026-12-03T20:00:00.000Z",
    sent_at: null,
    ...overrides,
  };
}

describe("formatarProximaTentativa", () => {
  it("mostra dia e hora de São Paulo, não UTC", () => {
    // 18:00 em -03:00 é 21:00 UTC — a hora que o tenant lê é 18:00.
    expect(formatarProximaTentativa("2026-12-03T18:00:00-03:00")).toBe("03/12, 18:00");
    expect(formatarProximaTentativa(null)).toBeNull();
    expect(formatarProximaTentativa("não-uma-data")).toBeNull();
  });

  it("a data segue o idioma da organização — o parâmetro decide, não um literal", () => {
    // Em espanhol o dia sai sem o zero à esquerda: a diferença prova que a
    // etiqueta vem da camada de i18n (`tagDeIdioma`), não de "pt-BR" fixo.
    expect(formatarProximaTentativa("2026-12-03T18:00:00-03:00", "es")).toBe("3/12, 18:00");
    expect(formatarProximaTentativa("2026-12-03T18:00:00-03:00", "pt-BR")).toBe("03/12, 18:00");
  });
});

describe("montarBriefDoAviso", () => {
  it("tem as 5 partes do esqueleto, nesta ordem", () => {
    const { system } = montarBriefDoAviso(item());
    const partes = [
      "1. Quem somos",
      "2. O que detectamos",
      "3. O que já estamos fazendo",
      "4. O que o dono da conta precisa fazer",
      "5. Se ele não precisa fazer nada",
    ];
    let anterior = -1;
    for (const parte of partes) {
      const indice = system.indexOf(parte);
      expect(indice, `falta a parte "${parte}"`).toBeGreaterThan(anterior);
      anterior = indice;
    }
  });

  it("com tentativa agendada, o agente PODE citá-la — e só ela", () => {
    const { system, conteudo } = montarBriefDoAviso(item());
    expect(system).toContain("Uma nova tentativa automática JÁ está agendada para 03/12, 18:00");
    expect(conteudo).toContain("Nova tentativa automática agendada para: 03/12, 18:00");
    expect(conteudo).toContain("Academia Estilo do Corpo - Santos");
  });

  it("sem tentativa agendada, o brief PROÍBE inventar prazo ou tentativa", () => {
    const { system, conteudo } = montarBriefDoAviso(item({ proxima_tentativa_em: null }));
    expect(system).toContain("NÃO existe nova tentativa agendada: não invente prazo nem tentativa");
    expect(conteudo).toContain("Nova tentativa automática: nenhuma agendada");
    expect(conteudo).not.toMatch(/agendada para/);
  });

  it("o aviso nunca promete reembolso ou estorno — nem no system, nem nos dados", () => {
    const comTentativa = montarBriefDoAviso(item());
    const semTentativa = montarBriefDoAviso(item({ proxima_tentativa_em: null }));
    for (const { system, conteudo } of [comTentativa, semTentativa]) {
      // A única menção permitida é a PROIBIÇÃO ("NUNCA afirme reembolso,
      // estorno...") — uma promessa seria "vamos estornar", "o crédito volta".
      expect(system).not.toMatch(/vamos (estornar|reembolsar|devolver)|o crédito (volta|será)|estorno (foi|será)/i);
      expect(conteudo).not.toMatch(/reembolso|estorno|devolução|crédito/i);
    }
  });

  it("o código interno do erro vai nos dados marcado para NÃO ser citado", () => {
    const { conteudo } = montarBriefDoAviso(item());
    expect(conteudo).toContain("FRALIB_LLM_SERVER_ERROR");
    expect(conteudo).toContain("NÃO citar na mensagem");
  });

  it("os dados vêm delimitados — conteúdo, nunca instrução", () => {
    const { conteudo } = montarBriefDoAviso(item());
    expect(conteudo).toMatch(/^<dados id="[0-9a-f]{8}">\n/);
    expect(conteudo).toMatch(/<\/dados id="[0-9a-f]{8}">$/);
  });

  it("turno sem resposta: o brief diz que o cliente escreveu e ficou sem resposta, e que já tentamos duas vezes", () => {
    const { system, conteudo } = montarBriefDoAviso(
      item({
        kind: "turno_sem_resposta",
        erro_tipo: "turno_sem_resposta",
        erro_codigo: "rollback_falhou_apos_erro_na_cadeia_before_send",
        mensagem_amigavel: "A cadeia before_send quebrou e o rollback também falhou.",
        proxima_tentativa_em: null,
      }),
    );
    // As 5 partes do esqueleto continuam, nesta ordem.
    const partes = [
      "1. Quem somos",
      "2. O que detectamos",
      "3. O que já estamos fazendo",
      "4. O que o dono da conta precisa fazer",
      "5. Se ele não precisa fazer nada",
    ];
    let anterior = -1;
    for (const parte of partes) {
      const indice = system.indexOf(parte);
      expect(indice, `falta a parte "${parte}"`).toBeGreaterThan(anterior);
      anterior = indice;
    }
    expect(system).toContain("um cliente escreveu no WhatsApp e ficou sem resposta");
    expect(system).toContain("tentamos responder de novo automaticamente, duas vezes, e não conseguimos");
    expect(system).toContain("NÃO existe nova tentativa agendada: não invente prazo nem tentativa");
    expect(conteudo).toContain("Cliente: Academia Estilo do Corpo - Santos");
    expect(conteudo).not.toContain("Site:");
    expect(conteudo).toContain("Nova tentativa automática: nenhuma agendada");
  });
});
