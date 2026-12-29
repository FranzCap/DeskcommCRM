/**
 * A INSTRUÇÃO DO SYNC NO CONFIG DA CAMPANHA: o sync do FraLib grava o
 * documento do vendedor inteiro em `config.instruction` (5.252 caracteres
 * medidos em 29/dez/2026 nas 9 campanhas com WhatsApp WORKING). O
 * `campaignConfigSchema` tinha o teto do briefing da tela (2.000), o
 * `parse` recusava o config inteiro a cada tick, a campanha pausava com
 * «Falha inesperada no envio», o vigia religava em loop e o dia fechou
 * com zero envio. O teto do config é o do documento (8.000); a edição
 * pela tela (`briefingDaCampanhaSchema`) segue com 2.000.
 */
import { describe, expect, it } from "vitest";

import { briefingDaCampanhaSchema, campaignConfigSchema } from "./schema";

const CONFIG_DO_SEED = {
  ofertas: ["site"],
  agent_id: "22222222-2222-4222-2222-222222222222",
  stage_id: "f6f6e626-5410-5872-a69c-1b03a31a4656",
  exit_offer: "first_message",
  daily_limit: 15,
  instruction: "Abrir citando 1 fato real da empresa e fechar com 1 pergunta curta.",
  pipeline_id: "56490001-0000-0000-0000-000000000001",
  funnel_entry: "on_send",
  qualification:
    "Responder se tem interesse em modernizar a presença online e receber alunos pelo WhatsApp.",
  legal_basis_ref: "Legítimo interesse comercial B2B conforme art. 7º, IX da LGPD.",
  interval_minutes: 13,
  channel_session_id: "60a87f28-0489-4af1-8ffb-cb962cb84bde",
  fonte_da_abordagem: "agente",
  qualified_stage_id: "98336398-f030-53af-9815-820552872bcb",
  exigir_aprovacao_da_previa: false,
};

describe("instruction do sync no config da campanha", () => {
  it("o caso do incidente passa: instruction de 5.252 caracteres gravada pelo sync", () => {
    const instruction = "x".repeat(5252);
    const r = campaignConfigSchema.safeParse({ ...CONFIG_DO_SEED, instruction });
    expect(r.success).toBe(true);
  });

  it("aceita até 8.000 e recusa acima", () => {
    expect(
      campaignConfigSchema.safeParse({ ...CONFIG_DO_SEED, instruction: "x".repeat(8000) })
        .success,
    ).toBe(true);
    expect(
      campaignConfigSchema.safeParse({ ...CONFIG_DO_SEED, instruction: "x".repeat(8001) })
        .success,
    ).toBe(false);
  });

  it("a edição pela tela segue com o teto do briefing (2.000)", () => {
    const r = briefingDaCampanhaSchema.safeParse({
      instruction: "x".repeat(5252),
      qualification: CONFIG_DO_SEED.qualification,
      ofertas: ["site"],
    });
    expect(r.success).toBe(false);
  });
});
