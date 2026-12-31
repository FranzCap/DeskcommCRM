import { registerAction } from "@/lib/automation/actions";
import type { ActionCtx, ActionResultDetail } from "@/lib/automation/types";
import { executarMensagemEscritaPelaIA } from "@/lib/automation/actions/send-ai-message";
import { checarGuardasDeContato } from "@/lib/automation/guarda-do-contato";
import { instanteDoEnvio } from "@/lib/automation/instante-do-envio";
import { renderTemplate } from "@/lib/automation/template";
import { loadPublishedAgentConfig } from "@/lib/agent-engine/agent/agent-config";
import { getRequestPool } from "@/lib/agent-engine/db/request-pool";
import { adiarAteAJanelaAbrir } from "@/lib/automation/janela-do-canal";
import { checkDailyLimit } from "@/lib/automation/throttle";
import { protecaoAgendaSupabase } from "@/lib/agenda/protecao-followup";
import { decidirNoEnvio, lerEscolhaNoEnvio } from "@/lib/agenda/escolha-no-envio";

/**
 * Ação legada `send_whatsapp_message`.
 *
 * O `template` gravado NÃO é mais corpo enviável: vira objetivo/fato e quem
 * escreve é o agente publicado do número (ou `agent_id`, quando a regra já
 * aponta um). Sem agente/modelo, a ação falha/espera pelo caminho da IA —
 * nunca cai para o texto pronto.
 */
async function postponeUntil(ctx: ActionCtx, config: Record<string, unknown>): Promise<string | null> {
  const contato = checarGuardasDeContato(ctx);
  if (!contato.ok) return null;
  const protection = (await protecaoAgendaSupabase(ctx.admin, ctx.organizationId, [contato.contact.id])).get(contato.contact.id)!;
  if (protection.motivo === "leitura_indisponivel") throw new Error("agenda_read_failed");
  const decisao = decidirNoEnvio(protection, lerEscolhaNoEnvio(config));
  if (decisao.acao === "adiar") return decisao.reavaliar_em;
  if (decisao.acao === "pular") ctx.anotarPuloPelaAgenda?.(decisao.appointment_id);
  const sessionId = typeof config.channel_session_id === "string" ? config.channel_session_id : null;
  if (!sessionId) return null;
  const foraDaJanela = await adiarAteAJanelaAbrir(ctx.admin, ctx.organizationId, sessionId);
  if (foraDaJanela) return foraDaJanela;
  const daily = await checkDailyLimit(ctx.admin, ctx.organizationId, sessionId);
  return daily.allowed ? null : (daily.retry_at ?? null);
}

async function execute(ctx: ActionCtx, config: Record<string, unknown>): Promise<ActionResultDetail> {
  const sessionId = typeof config.channel_session_id === "string" ? config.channel_session_id : null;
  const template = typeof config.template === "string" ? config.template.trim() : "";
  if (!sessionId || !template) {
    return { type: "send_whatsapp_message", status: "failed", error: "missing_config" };
  }
  const guarda = checarGuardasDeContato(ctx);
  if (!guarda.ok) {
    return { type: "send_whatsapp_message", status: "skipped", detail: { reason: guarda.reason } };
  }
  let agentId = typeof config.agent_id === "string" && config.agent_id.trim() ? config.agent_id.trim() : null;
  if (!agentId) {
    try {
      const agente = await loadPublishedAgentConfig(
        getRequestPool(),
        ctx.organizationId,
        sessionId,
        guarda.contact.id,
      );
      agentId = agente?.agentId ?? null;
    } catch {
      agentId = null;
    }
  }
  if (!agentId) {
    return {
      type: "send_whatsapp_message",
      status: "failed",
      error: "sem_agente_publicado",
      detail: { reason: "sem_agente_publicado" },
    };
  }
  const agora = await instanteDoEnvio(ctx.admin, ctx.organizationId, template);
  const objetivo = renderTemplate(template, ctx.context, undefined, agora);
  return executarMensagemEscritaPelaIA(
    ctx,
    {
      ...config,
      agent_id: agentId,
      instruction:
        "Objetivo desta automação, migrado de um texto antigo. Escreva uma mensagem nova, com suas palavras, " +
        "preservando exatamente só links, valores, datas e fatos necessários. Não copie a redação antiga:\n" +
        objetivo,
    },
    "send_whatsapp_message",
  );
}

registerAction({ type: "send_whatsapp_message", postponeUntil, execute });
