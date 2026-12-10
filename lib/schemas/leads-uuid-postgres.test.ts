/**
 * O UUID NO FORMATO QUE O POSTGRES ACEITA: os funis semeados têm id versão 0
 * (3º grupo 0000, 4º grupo 0000), que o Postgres aceita como `uuid` mas o
 * `z.string().uuid()` do Zod 4 rejeita (exige versão [1-8] no 3º grupo e
 * variante [89ab] no 4º). A criação de negócio no funil "Prospecção SDR &
 * Demonstração" (`56490001-0000-0000-0000-000000000001`) falhava com
 * "Invalid UUID" antes de qualquer chamada de rede, e clonar para um funil
 * semeado falharia do mesmo jeito. Aqui mora a forma aceita.
 */
import { describe, expect, it } from "vitest";

import { cloneLeadSchema, createLeadSchema } from "./leads";

// Os 6 funis semeados com id versão 0 — todos com a criação quebrada do
// mesmo jeito antes do conserto.
const FUNIS_VERSAO_0 = [
  "b2b20001-0000-0000-0000-000000000001", // Energia Solar Fotovoltaica
  "b2b20002-0000-0000-0000-000000000002", // Aquecimento de Piscinas
  "b2b20003-0000-0000-0000-000000000003", // Aquecimento Solar de Banho (Boiler)
  "a1a10001-0000-0000-0000-000000000001", // Vendas de Tokens & Chaves
  "a1a10002-0000-0000-0000-000000000002", // Regua de Vencimentos & Cobranca
  "56490001-0000-0000-0000-000000000001", // Prospeccao SDR & Demonstracao
] as const;

// Etapa válida (UUID v5) — a etapa nunca foi o problema.
const STAGE_ID = "f6f6e626-5410-5872-a69c-1b03a31a4656";

describe("pipeline_id no formato do Postgres em createLeadSchema", () => {
  it("aceita os 6 funis semeados com id versão 0", () => {
    for (const pipeline_id of FUNIS_VERSAO_0) {
      const r = createLeadSchema.safeParse({
        pipeline_id,
        stage_id: STAGE_ID,
        title: "Teste",
      });
      expect(r.success, pipeline_id).toBe(true);
    }
  });

  it("rejeita id fora do formato hexadecimal", () => {
    for (const pipeline_id of [
      "nao-e-um-uuid",
      "56490001-0000-0000-0000-00000000000g",
      "56490001-0000-0000-0000-0000000000012",
      "",
    ]) {
      const r = createLeadSchema.safeParse({
        pipeline_id,
        stage_id: STAGE_ID,
        title: "Teste",
      });
      expect(r.success, JSON.stringify(pipeline_id)).toBe(false);
    }
  });

  it("os demais UUIDs mantêm o RFC 4122 estrito", () => {
    // stage_id versão 0 continua recusado: o seed não usa esse formato ali.
    expect(
      createLeadSchema.safeParse({
        pipeline_id: "56490001-0000-0000-0000-000000000001",
        stage_id: "f6f6e626-5410-0000-a69c-1b03a31a4656",
        title: "Teste",
      }).success,
    ).toBe(false);
  });
});

describe("pipeline_id no formato do Postgres em cloneLeadSchema", () => {
  it("aceita clonar para um funil semeado com id versão 0", () => {
    expect(
      cloneLeadSchema.safeParse({
        pipeline_id: "56490001-0000-0000-0000-000000000001",
      }).success,
    ).toBe(true);
  });

  it("rejeita id fora do formato hexadecimal", () => {
    expect(cloneLeadSchema.safeParse({ pipeline_id: "nao-e-um-uuid" }).success).toBe(
      false,
    );
  });
});
