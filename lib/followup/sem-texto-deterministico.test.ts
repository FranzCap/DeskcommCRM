import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const raiz = join(__dirname, "..", "..");
const fonte = (p: string) => readFileSync(join(raiz, p), "utf8");

/**
 * Ordem do dono (31/dez/2026): nenhum agente manda texto determinístico ou
 * injetado. Este teste é a cerca: se um caminho de envio sem modelo voltar,
 * ele quebra aqui antes de chegar ao cliente.
 */
describe("zero caminho vivo de texto pronto no agente", () => {
  it("enviar-texto-fixo não existe mais", () => {
    expect(existsSync(join(raiz, "lib/followup/enviar-texto-fixo.ts"))).toBe(false);
  });

  it("follow-up, central e re-entrada não têm emissor fixo", () => {
    const turno = fonte("lib/agent-engine/agent/followup-turn.ts");
    expect(turno).not.toContain("sendFixedOutbound");
    expect(turno).not.toContain("runDeterministicReentry");
    expect(turno).not.toContain("mensagemFixaDaAbordagemInicial");
    expect(fonte("lib/followup/node-handlers.ts")).not.toContain("fraseDeConfirmacao");
    expect(fonte("lib/followup/engine.ts")).not.toContain("fixed_body:");
  });

  it("automação legada delega ao agente, não renderiza template como corpo", () => {
    const automacao = fonte("lib/automation/actions/send-whatsapp.ts");
    expect(automacao).toContain("executarMensagemEscritaPelaIA");
    expect(automacao).not.toContain("sendMessageHandler");
  });

  it("disclosure nunca é prependado ao corpo do agente", () => {
    const gate = fonte("lib/agent-engine/guardrails/before-send.ts");
    expect(gate).not.toContain("prependDisclosure(ctx.body");
    expect(gate).toContain("mode: 'veto'");
  });

  it("publish recusa passo determinístico e paleta não oferece match_reply", () => {
    expect(fonte("lib/followup/validate-publish.ts")).toContain("passo_deterministico");
    const superficies = fonte("lib/followup/validate-publish.ts").match(
      /NOS_DA_SUPERFICIE[\s\S]*?\};/,
    )?.[0];
    expect(superficies).not.toContain("match_reply");
  });
});
