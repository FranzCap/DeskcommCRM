/**
 * Kanban automático, parte C (plano 03/dez) — o envio da fila movendo o card.
 *
 * Dois efeitos, os dois best-effort e nenhum deles derruba o envio:
 *
 * 1. `marcarAbordadoNoKanban` (item 2): o envio com sucesso grava
 *    `lead_state = contacted` (determinístico, sem modelo) e o espelho leva
 *    o card para Abordado D0. O webhook já cria o lead em Lead Capturado
 *    (migration 9525), então o quadro mostra "na fila" → "abordado" no envio.
 * 2. `registrarFollowUpEnviadoNoCard` (item 3): o follow-up enviado deixa
 *    uma linha na timeline do card (`followup_sent`).
 *
 * Idempotência e regressão: `applyLeadStateUpdate` com o lead já em
 * `contacted` é no-op (sem transição, sem espelho); com o lead além de
 * `contacted` devolve `invalid_transition` — aqui é "já avançado", não erro:
 * o grafo só permite avançar e a transição inválida nunca vira exceção nem
 * regride o card. Falha do espelho vira warn no log (o harness é a fonte da
 * verdade do funil); falha da atividade vira warn. Nenhuma das duas abre
 * item de inbox — o envio não é turno de resposta e não há decisão humana
 * pendente aqui.
 *
 * Isolamento por tenant: toda leitura e escrita filtra `organization_id` do
 * item da fila (fonte confiável — o tick já resolveu a org); o espelho
 * recebe os `pipelineIds` da versão publicada do agente que enviou, então
 * um contato com negócio aberto noutro funil do mesmo tenant não é movido
 * (`fora_do_escopo` no sync).
 */
import type pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";
import { applyLeadStateUpdate } from "@/lib/agent-engine/agent/lead-state";
import { mirrorLeadStageToCrm } from "@/lib/agent-engine/edge/crm/move-lead-stage";
import { emitLeadActivity } from "@/lib/leads/activity-emitter";
import type { CrmEdgeConfig } from "@/lib/agent-engine/edge/crm/mcp-client";

/** Os funis que a versão publicada deste agente pode escrever. */
export async function carregarFunisDoAgente(
  pool: pg.Pool,
  organizationId: string,
  agentId: string,
): Promise<string[] | null> {
  try {
    const { rows } = await pool.query<{ pipeline_ids: string[] | null }>(
      `SELECT v.pipeline_ids
         FROM ai_agents a
         JOIN ai_agent_versions v ON v.id = a.published_version_id
        WHERE a.organization_id = $1
          AND a.id = $2
          AND a.archived_at IS NULL
          AND v.status = 'published'`,
      [organizationId, agentId],
    );
    const ids = rows[0]?.pipeline_ids ?? null;
    return ids === null ? null : [...ids];
  } catch (err) {
    logger.warn("[fila-b2b-kanban] funis do agente não lidos; espelho pulado", {
      organization_id: organizationId,
      agent_id: agentId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export interface MarcarAbordadoInput {
  organizationId: string;
  /** O agente que enviou (por origem — o mesmo do envio). */
  agentId: string;
  /**
   * `lead_state` é por CONTATO: o `contact_id` do item da fila. Nulo = sem
   * contato para marcar (não acontece no tick — o envio exige contato —, mas
   * a função não assume: vira no-op com motivo, nunca exceção).
   */
  contactId: string | null;
  /** `crm_leads.id` — só para o log. */
  leadId: string | null;
  queueItemId: string;
  requestId: string;
}

export interface ResultadoMarcarAbordado {
  /** O harness avançou para `contacted` nesta chamada. */
  avancou: boolean;
  /** O espelho moveu o card (`true`), recusou (`false`) ou nem tentou (`null`). */
  espelhoOk: boolean | null;
  /** O motivo da recusa do espelho, quando houve (diagnóstico, não erro). */
  espelhoMotivo?: string;
}

/** Injetáveis só para teste — em produção são sempre as implementações reais. */
export interface DepsMarcarAbordado {
  aplicarEstado?: typeof applyLeadStateUpdate;
  espelhar?: typeof mirrorLeadStageToCrm;
  carregarFunis?: typeof carregarFunisDoAgente;
}

/**
 * Marca o envio no funil do agente. NUNCA lança: qualquer falha vira retorno
 * com o motivo, e o tick segue — o envio já foi aceito e a cadência não pode
 * morrer por causa do quadro.
 */
export async function marcarAbordadoNoKanban(
  pool: pg.Pool,
  crmCfg: CrmEdgeConfig,
  input: MarcarAbordadoInput,
  deps: DepsMarcarAbordado = {},
): Promise<ResultadoMarcarAbordado> {
  const aplicar = deps.aplicarEstado ?? applyLeadStateUpdate;
  const espelhar = deps.espelhar ?? mirrorLeadStageToCrm;
  const carregarFunis = deps.carregarFunis ?? carregarFunisDoAgente;

  if (!input.contactId) {
    return { avancou: false, espelhoOk: null, espelhoMotivo: "sem_contato" };
  }

  let update;
  try {
    update = await aplicar(
      pool,
      { tenantId: input.organizationId, leadId: input.contactId },
      { stage: "contacted" },
    );
  } catch (err) {
    // O harness é a fonte da verdade: se nem ele gravou, o card não pode
    // andar — mas o envio já saiu, então isto é warn, nunca exceção.
    logger.warn("[fila-b2b-kanban] lead_state não gravado; card não movido", {
      organization_id: input.organizationId,
      queue_item_id: input.queueItemId,
      lead_id: input.leadId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { avancou: false, espelhoOk: null, espelhoMotivo: "harness_indisponivel" };
  }

  if (!update.ok) {
    // `invalid_transition` = o lead já está em `contacted` ou além: nada a
    // fazer e nada a regredir — o grafo só anda para frente. `invalid_payload`
    // não acontece aqui (o payload é literal deste módulo), mas cai no mesmo
    // ramo: sem transição válida, sem espelho, sem exceção.
    return { avancou: false, espelhoOk: null, espelhoMotivo: update.error.code };
  }
  if (update.transition === null) {
    // No-op idempotente: já estava em `contacted` (retry do tick ou
    // follow-up depois da abordagem) — o card já está onde deveria.
    return { avancou: false, espelhoOk: null, espelhoMotivo: "ja_em_contacted" };
  }

  const funis = await carregarFunis(pool, input.organizationId, input.agentId);
  if (funis === null) {
    // Sem funis resolvidos não há escopo seguro para o espelho: o harness
    // avançou (e fica), o card espera o próximo turno — que resolve o escopo
    // pelo caminho de sempre.
    return { avancou: true, espelhoOk: null, espelhoMotivo: "sem_funis_do_agente" };
  }

  let espelho;
  try {
    espelho = await espelhar(pool, crmCfg, {
      tenantId: input.organizationId,
      leadId: input.contactId,
      toStage: "contacted",
      pipelineIds: funis,
    });
  } catch (err) {
    logger.warn("[fila-b2b-kanban] espelho de stage falhou; harness mantido", {
      organization_id: input.organizationId,
      queue_item_id: input.queueItemId,
      lead_id: input.leadId,
      to_stage: "contacted",
      error: err instanceof Error ? err.message : String(err),
    });
    return { avancou: true, espelhoOk: false, espelhoMotivo: "espelho_lancou_excecao" };
  }
  if (!espelho.ok) {
    // Recusa de negócio (`sem_mapeamento`, `fora_do_escopo`,
    // `conflito_humano`…) ou incidente (`crm_error`): o card fica onde está
    // e o motivo vai para o log — o mesmo desenho do turno de resposta, sem
    // o item de inbox (não há decisão humana pendente num envio).
    logger.warn("[fila-b2b-kanban] espelho de stage recusado; harness mantido", {
      organization_id: input.organizationId,
      queue_item_id: input.queueItemId,
      lead_id: input.leadId,
      to_stage: "contacted",
      reason: espelho.reason,
      detail: espelho.detail,
    });
    return { avancou: true, espelhoOk: false, espelhoMotivo: espelho.reason };
  }
  return { avancou: true, espelhoOk: true };
}

export interface RegistrarFollowUpEnviadoInput {
  organizationId: string;
  agentId: string;
  contactId: string | null;
  /** `crm_leads.id` — sem ele não há card para ancorar a linha. */
  leadId: string | null;
  queueItemId: string;
  requestId: string;
}

/**
 * O follow-up enviado deixa uma linha na timeline do card. Best-effort: a
 * falha vira warn (a linha é rastro, não o envio — e o rastro da ponte em
 * `prospecting_queue_events` já existe para o mesmo envio).
 */
export async function registrarFollowUpEnviadoNoCard(
  admin: SupabaseClient,
  input: RegistrarFollowUpEnviadoInput,
): Promise<boolean> {
  if (!input.leadId) return false;
  try {
    const resultado = await emitLeadActivity(admin, {
      organizationId: input.organizationId,
      leadId: input.leadId,
      contactId: input.contactId,
      type: "followup_sent",
      sourceModule: "fila-b2b",
      sourceId: input.queueItemId,
      actor: { type: "ai_agent", id: input.agentId, role: "ai_operator", agent_id: input.agentId },
      reason: "Follow-up da fila enviado no WhatsApp.",
      payload: { queue_item_id: input.queueItemId, request_id: input.requestId },
    });
    if (!resultado.ok) {
      logger.warn("[fila-b2b-kanban] atividade de follow-up enviado não gravada", {
        organization_id: input.organizationId,
        queue_item_id: input.queueItemId,
        lead_id: input.leadId,
        error: resultado.error,
      });
    }
    return resultado.ok;
  } catch (err) {
    logger.warn("[fila-b2b-kanban] atividade de follow-up enviado falhou", {
      organization_id: input.organizationId,
      queue_item_id: input.queueItemId,
      lead_id: input.leadId,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}
