/**
 * O `followup_days` NO CONFIG DA CAMPANHA: o sync do FraLib grava
 * `followup_days` (dias até o follow-up da abordagem, default 2) no `config`
 * da campanha — e o `campaignConfigSchema` é `.strict()`. Sem a chave no
 * schema, o `parse` recusava o config inteiro (`unrecognized_keys:
 * ["followup_days"]`) e a campanha pausava sozinha com «Falha inesperada no
 * envio» (10/dez, tenant 6, 51 s depois do sync). Aqui mora a forma aceita:
 * o campo é opcional, inteiro, de 1 a 30 — espelhando o lado FraLib
 * (`tenant-config-fralib.ts:77`).
 */
import { describe, expect, it } from "vitest";

import { campaignConfigSchema } from "./schema";

// O config exato da campanha "Canary Test Franz SDR Native" no banco — o
// mesmo de `schema-uuid-postgres.test.ts`.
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

describe("followup_days no config da campanha", () => {
  it("o caso do incidente passa: followup_days: 2 gravado pelo sync do FraLib", () => {
    const r = campaignConfigSchema.safeParse({ ...CONFIG_DO_SEED, followup_days: 2 });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.followup_days).toBe(2);
  });

  it("sem o campo continua passando: campanha gravada antes segue igual", () => {
    const r = campaignConfigSchema.safeParse(CONFIG_DO_SEED);
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.followup_days).toBeUndefined();
  });

  it("aceita os extremos do intervalo (1 e 30)", () => {
    for (const v of [1, 30]) {
      expect(
        campaignConfigSchema.safeParse({ ...CONFIG_DO_SEED, followup_days: v }).success,
        `followup_days=${v} tem de passar`,
      ).toBe(true);
    }
  });

  it("recusa fora do intervalo, não-inteiro e não-número", () => {
    for (const v of [0, 31, -1, 2.5, "2", null]) {
      expect(
        campaignConfigSchema.safeParse({ ...CONFIG_DO_SEED, followup_days: v }).success,
        `followup_days=${JSON.stringify(v)} não pode passar`,
      ).toBe(false);
    }
  });
});
