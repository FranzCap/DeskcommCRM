import { describe, expect, it } from "vitest";
import {
  adiamentoFinitoDaFila,
  motivoObrigatorioDaFila,
  sitePublicadoValido,
  PISO_ADIAMENTO_FILA_MS,
  TETO_ADIAMENTO_FILA_MS,
} from "./fila-b2b-regras";
import { fatosDoBrief } from "./angulo-sdr";

const AGORA = new Date("2026-12-30T15:00:00.000Z");

describe("gate global da fila: infinity proibido", () => {
  it("null, inválido e infinity viram rechecagem em 24h, nunca infinity", () => {
    for (const ate of [null, undefined, new Date(Number.NaN), new Date(Number.POSITIVE_INFINITY)]) {
      const r = adiamentoFinitoDaFila(ate, AGORA);
      expect(Number.isFinite(r.getTime())).toBe(true);
      expect(r.getTime()).toBe(AGORA.getTime() + 24 * 3600 * 1000);
    }
  });
  it("passado ganha o piso e futuro distante é cortado no teto de 7 dias", () => {
    expect(adiamentoFinitoDaFila(new Date(AGORA.getTime() - 1000), AGORA).getTime()).toBe(
      AGORA.getTime() + PISO_ADIAMENTO_FILA_MS,
    );
    expect(
      adiamentoFinitoDaFila(new Date(AGORA.getTime() + 365 * 24 * 3600 * 1000), AGORA).getTime(),
    ).toBe(AGORA.getTime() + TETO_ADIAMENTO_FILA_MS);
  });
  it("adiamento normal dentro da faixa passa intacto", () => {
    const ate = new Date(AGORA.getTime() + 15 * 60 * 1000);
    expect(adiamentoFinitoDaFila(ate, AGORA).getTime()).toBe(ate.getTime());
  });
});

describe("gate global da fila: motivo obrigatório", () => {
  it("motivo vazio nunca grava vazio", () => {
    expect(motivoObrigatorioDaFila(null)).toBe("motivo_nao_informado");
    expect(motivoObrigatorioDaFila("  ")).toBe("motivo_nao_informado");
    expect(motivoObrigatorioDaFila(" teto_diario_atingido ")).toBe("teto_diario_atingido");
  });
});

describe("gate global da fila: fonte única do site publicado", () => {
  it("site_gerado exige URL http(s) publicada", () => {
    expect(sitePublicadoValido("https://app.seunegociofralib.site/sites/6/demo/")).toContain(
      "/sites/6/demo/",
    );
    expect(sitePublicadoValido(null)).toBeNull();
    expect(sitePublicadoValido("")).toBeNull();
    expect(sitePublicadoValido("javascript:alert(1)")).toBeNull();
    expect(sitePublicadoValido("nao-e-url")).toBeNull();
  });
  it("o site do item vence a cópia do card; sem item, o card é o fato", () => {
    const doItem = "https://app.seunegociofralib.site/sites/6/certo/";
    const doCard = "https://app.seunegociofralib.site/sites/6/velho/";
    expect(fatosDoBrief({ site_url: doCard }, doItem).siteUrl).toBe(doItem);
    expect(fatosDoBrief({ site_url: doCard }).siteUrl).toBe(doCard);
    expect(fatosDoBrief({}, doItem).siteUrl).toBe(doItem);
  });
});
