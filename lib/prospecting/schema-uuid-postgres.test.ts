/**
 * O UUID NO FORMATO QUE O POSTGRES ACEITA: o seed da Fila B2B (migration 9516)
 * grava `agent_id 22222222-2222-4222-2222-222222222222` e `pipeline_id
 * 56490001-0000-0000-0000-000000000001` no config da campanha — hex 8-4-4-4-12
 * que o Postgres aceita como `uuid`, mas o `z.string().uuid()` do Zod 4
 * rejeita (exige versão [1-8] no 3º grupo e variante [89ab] no 4º). O tick
 * quebrava no `parse` e a campanha pausava sozinha, sem enviar nada. Aqui
 * mora a forma aceita.
 */
import { describe, expect, it } from "vitest";

import { campaignConfigSchema, uuidPostgresSchema } from "./schema";

// O config exato da campanha "Canary Test Franz SDR Native" no banco.
const CONFIG_DO_SEED = {
  ofertas: ["site"],
  agent_id: "22222222-2222-4222-2222-222222222222",
  stage_id: "f6f6e626-5410-5872-a69c-1b03a31a4656",
  exit_offer: "first_message",
  daily_limit: 10,
  instruction:
    "Abrir de igual para igual citando 1 fato real observado da empresa e o contraste com quem aparece na frente nas buscas locais da cidade (sem citar site, prévia, rascunho ou link). Fechar com 1 pergunta curta e direta.",
  pipeline_id: "56490001-0000-0000-0000-000000000001",
  funnel_entry: "on_send",
  qualification:
    "Responder se tem interesse em modernizar a presença online e receber alunos pelo WhatsApp.",
  legal_basis_ref: "Legítimo interesse comercial B2B conforme art. 7º, IX da LGPD.",
  interval_minutes: 5,
  channel_session_id: "60a87f28-0489-4af1-8ffb-cb962cb84bde",
  fonte_da_abordagem: "agente",
  qualified_stage_id: "98336398-f030-53af-9815-820552872bcb",
  exigir_aprovacao_da_previa: false,
};

describe("uuid no formato do Postgres no config da campanha", () => {
  it("o config do seed (migration 9516) passa: os dois sentinelas são aceitos", () => {
    const r = campaignConfigSchema.safeParse(CONFIG_DO_SEED);
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.agent_id).toBe("22222222-2222-4222-2222-222222222222");
      expect(r.data.pipeline_id).toBe("56490001-0000-0000-0000-000000000001");
    }
  });

  it("rejeita lixo em agent_id e pipeline_id", () => {
    for (const campo of ["agent_id", "pipeline_id"] as const) {
      for (const v of [
        "nao-e-um-uuid",
        "22222222-2222-4222-2222",
        "22222222-2222-4222-2222-22222222222g",
        "",
        "22222222222242222222222222222222",
      ]) {
        expect(
          campaignConfigSchema.safeParse({ ...CONFIG_DO_SEED, [campo]: v }).success,
          `${campo}=${JSON.stringify(v)} não pode passar`,
        ).toBe(false);
      }
    }
  });

  it("os demais UUIDs do config mantêm o RFC 4122 estrito", () => {
    // 4º grupo fora de [89ab] e 3º grupo sem versão: o seed não usa esses
    // formatos nesses campos, então o `uuid()` estrito continua valendo ali.
    expect(
      campaignConfigSchema.safeParse({
        ...CONFIG_DO_SEED,
        channel_session_id: "60a87f28-0489-4af1-0ffb-cb962cb84bde",
      }).success,
    ).toBe(false);
    expect(
      campaignConfigSchema.safeParse({
        ...CONFIG_DO_SEED,
        stage_id: "f6f6e626-5410-0000-a69c-1b03a31a4656",
      }).success,
    ).toBe(false);
    expect(
      campaignConfigSchema.safeParse({
        ...CONFIG_DO_SEED,
        qualified_stage_id: "98336398-f030-53af-0815-820552872bcb",
      }).success,
    ).toBe(false);
  });
});

describe("uuidPostgresSchema", () => {
  it("aceita os sentinelas e um UUID v4 comum", () => {
    for (const v of [
      "22222222-2222-4222-2222-222222222222",
      "56490001-0000-0000-0000-000000000001",
      "46facf0b-a233-48c9-abb2-22aa3a685d46",
    ]) {
      expect(uuidPostgresSchema.safeParse(v).success, v).toBe(true);
    }
  });

  it("rejeita o que não é hex 8-4-4-4-12", () => {
    for (const v of [
      "",
      "abc",
      "22222222-2222-4222-2222-22222222222g",
      "22222222_2222_4222_2222_222222222222",
    ]) {
      expect(uuidPostgresSchema.safeParse(v).success, JSON.stringify(v)).toBe(false);
    }
  });
});
