import { describe, expect, it } from "vitest";
import {
  elegibilidadeWhatsappFila,
  itemAbordagemExpirado,
  resolverAgenteDaFila,
  VALIDADE_ABORDAGEM_DIAS,
  type OrigemFilaB2B,
} from "./fila-b2b-regras";

/**
 * O agente da abordagem, por org (conserto do travamento multi-tenant,
 * dez/2026): `site_gerado` usa o agente da CAMPANHA do item (o SDR do
 * próprio tenant); `hunter_b2b` continua no mapa fixo (B2B) — as campanhas
 * de hunter do tenant 2 carregam o SDR no `config.agent_id`, e mandar o
 * hunter com o SDR seria regressão (258 itens hunter na 46facf0b).
 */
const SDR = "22222222-2222-4222-2222-222222222222";
const B2B = "b2b00000-0000-4000-a000-000000000001";
const SDR_DO_82 = "17788e21-1f6c-43ad-90d3-d76db3a5f9db";

describe("resolverAgenteDaFila", () => {
  it("site com agente na campanha → o agente da campanha", () => {
    expect(resolverAgenteDaFila(SDR_DO_82, "site_gerado")).toBe(SDR_DO_82);
  });

  it("site sem agente na campanha (null) → o do mapa (SDR do tenant 2)", () => {
    expect(resolverAgenteDaFila(null, "site_gerado")).toBe(SDR);
  });

  it("hunter com agente da campanha (SDR) → o do mapa (B2B) — trava contra a regressão dos 258 hunter", () => {
    expect(resolverAgenteDaFila(SDR, "hunter_b2b")).toBe(B2B);
  });

  it("origem sem entrada no mapa → null (fail-closed)", () => {
    expect(resolverAgenteDaFila(null, "boas_vindas" as OrigemFilaB2B)).toBeNull();
  });
});


describe("itemAbordagemExpirado — fila só de lead novo", () => {
  const agora = new Date("2026-12-31T21:00:00Z");
  it("validade é 7 dias", () => {
    expect(VALIDADE_ABORDAGEM_DIAS).toBe(7);
  });
  it("item de ontem não expirou; item de 8 dias expirou", () => {
    expect(itemAbordagemExpirado("2026-12-30T21:00:00Z", agora)).toBe(false);
    expect(itemAbordagemExpirado("2026-12-23T20:59:00Z", agora)).toBe(true);
  });
  it("sem data não expira por chute", () => {
    expect(itemAbordagemExpirado(null, agora)).toBe(false);
    expect(itemAbordagemExpirado("lixo", agora)).toBe(false);
  });
});

describe("elegibilidadeWhatsappFila — fila só de WhatsApp confirmado", () => {
  const base = {
    tenantId: 6,
    finalidade: "abordagem_inicial" as const,
    telefone: "5541999998888",
    phoneWhatsapp: "sim",
  };
  it("confirmado é elegível; nao_sei não aborda; nao descarta", () => {
    expect(elegibilidadeWhatsappFila(base)).toBe("elegivel");
    expect(elegibilidadeWhatsappFila({ ...base, phoneWhatsapp: "nao_sei" })).toBe(
      "nao_confirmado",
    );
    expect(elegibilidadeWhatsappFila({ ...base, phoneWhatsapp: null })).toBe(
      "nao_confirmado",
    );
    expect(elegibilidadeWhatsappFila({ ...base, phoneWhatsapp: "nao" })).toBe(
      "sem_whatsapp",
    );
  });
  it("sem telefone é perdido definitivo em qualquer tenant/finalidade", () => {
    expect(elegibilidadeWhatsappFila({ ...base, telefone: null })).toBe("sem_telefone");
    expect(
      elegibilidadeWhatsappFila({ ...base, tenantId: 2, telefone: "  " }),
    ).toBe("sem_telefone");
    expect(
      elegibilidadeWhatsappFila({ ...base, finalidade: "followup", telefone: "" }),
    ).toBe("sem_telefone");
  });
  it("follow-up já abordado e tenant 2 preservado só exigem telefone", () => {
    expect(
      elegibilidadeWhatsappFila({
        ...base,
        finalidade: "followup",
        phoneWhatsapp: "nao_sei",
      }),
    ).toBe("elegivel");
    expect(
      elegibilidadeWhatsappFila({ ...base, tenantId: 2, phoneWhatsapp: "nao_sei" }),
    ).toBe("elegivel");
  });
});
