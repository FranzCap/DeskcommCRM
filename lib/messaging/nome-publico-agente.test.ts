import { describe, expect, it } from "vitest";

import {
  nomeHistoricoSeguro,
  nomeInternoDeAgente,
  nomePublicoDoAgente,
} from "./nome-publico-agente";

describe("nome público do agente", () => {
  it("config vence o nome interno do registro", () => {
    expect(
      nomePublicoDoAgente("SDR Venda de Sites Locais - Tenant 153 [A/B B]", {
        nome_publico: "Davi",
        variante_interna: "b",
      }),
    ).toBe("Davi");
  });

  it("histórico antigo sem nome de gente não vaza", () => {
    expect(nomeHistoricoSeguro("SDR Venda de Sites Locais - Tenant 153 [A/B B]")).toBeNull();
    expect(nomeHistoricoSeguro("Central FraLib — Suporte")).toBeNull();
  });

  it("extrai só o nome de gente de rótulo antigo", () => {
    expect(nomeHistoricoSeguro("Gabriel [A/B B]")).toBe("Gabriel");
    expect(nomeHistoricoSeguro("Franz SDR (Venda de Sites Locais - Tenant 6)")).toBe("Franz");
    expect(nomeHistoricoSeguro("Davi Costa")).toBe("Davi Costa");
  });

  it("detecta vocabulário interno", () => {
    expect(nomeInternoDeAgente("Tenant 153")).toBe(true);
    expect(nomeInternoDeAgente("Davi")).toBe(false);
  });
});
