import { describe, expect, it } from "vitest";
import {
  resolverAgenteDaFila,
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
