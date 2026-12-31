import { describe, expect, it } from "vitest";

import { prefixoDeNomeGate, type GateContext } from "@/lib/agent-engine/guardrails/before-send";

/**
 * Caso medido em produção (2026-12-31, tenant 6, follow-up): saiu uma bolha só
 * com `Lunyx:` antes da mensagem do Franz. Não era assinatura configurada nem
 * nome do agente — o modelo escreveu o rótulo. Nome interno/assinatura nunca
 * abre mensagem de agente, em nenhum agente e nenhum caminho da cadeia.
 */
const ctx = (body: string) => ({ body }) as GateContext;

describe("gate prefixo_de_nome", () => {
  it.each([
    "Lunyx:",
    "Lunyx:\nOi, tudo bem? Passando por aqui de novo. Sou Franz.",
    "*Franz*\nOi, tudo bem?",
    "Franz D Capeleto:\nOi, tudo bem?",
    "*Assistente Virtual*\nComo posso ajudar?",
  ])("veta rótulo de quem fala: %j", (body) => {
    const r = prefixoDeNomeGate.evaluate(ctx(body));
    expect(r.pass).toBe(false);
    if (!r.pass) expect(r.code).toBe("name_prefix_leak");
  });

  it.each([
    "Oi, tudo bem? Passando por aqui de novo. Sou Franz.",
    "Horário: 8h às 18h, de segunda a sábado.",
    "*Relatório do dia — 22/dez*\nCadastros: 3",
    "*PROPOSTA Nº 2592*\nValor: R$ 1.497",
    "Franz: esse é o nome que aparece no seu cadastro, certo?",
    "Endereço da clínica:\nRua XV, 100",
  ])("não veta texto legítimo: %j", (body) => {
    expect(prefixoDeNomeGate.evaluate(ctx(body)).pass).toBe(true);
  });
});
