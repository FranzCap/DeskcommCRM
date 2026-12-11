/**
 * FILA ÚNICA (PR 4, Opção B) — a ponte única do fluxo para a fila B2B.
 *
 * Regra do dono: follow-up NÃO tem fila própria. O toque de texto fixo do
 * fluxo (nó `action` mode `text`, `purpose: "send_message"` + `fixed_body`)
 * nasce em `prospecting_queue_items` com `finalidade='followup'` — mesma
 * fila, mesmo teto diário, mesmo ritmo anti-ban, mesmo `pacing_ledger` e
 * mesmo registro que a abordagem. O retorno para a inscrição
 * (`completeTurnForEnrollment`) é do tick da fila
 * (`lib/prospecting/fila-b2b-store.ts`).
 *
 * O que NÃO vai para a fila na v1 (fallback explícito para `job_queue`,
 * onde o handler `followup_turn` continua existindo):
 * - `classify` / `plan_timing` (precisam de LLM/planejador);
 * - confirmação do `match_reply` (também é send_message+fixed_body — o
 *   marcador `node_type` no payload é o que a distingue do nó `action`);
 * - `ai_message` (sem corpo pronto), `template`, mídia e variações de
 *   redação (a fila transporta UM texto fixo; o resto fica no worker).
 *
 * Falha de resolução (sem tenant/campanha/canal/conversa/lead, dedup contra
 * item de outro dono, base legal revogada) LANÇA com o motivo: o motor grava
 * `turn_discarded` e rearma o enqueue com backoff (divergência 1) — nunca
 * item órfão, nunca toque morto em silêncio. Sem pool (`SUPABASE_DB_URL`
 * ausente) cai para `job_queue` em vez de erro, pelo mesmo motivo.
 *
 * Usada pelos TRÊS `TickDeps` de produção (cron do fluxo, inbound e
 * relógio) — uma função só, para a fila única não nascer furada (D1).
 */
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";

import { getRequestPool } from "@/lib/agent-engine/db/request-pool";
import { logger } from "@/lib/logger";
import {
  enfileirarItemFilaB2B,
  type EnqueueFilaB2BInput,
  type EnqueueFilaB2BResult,
} from "@/lib/prospecting/fila-b2b-store";

import type { EnqueueJobResult, FollowupJobRequest } from "./engine";
import { completeTurnForEnrollment, createPgAdminClient } from "./turn-bridge";

/** Quanto a inscrição estaciona enquanto o item espera na fila (campanha
 *  pausada, sessão caída, teto, lote). O envio, quando sair, completa a
 *  inscrição na hora — o estacionamento não atrasa o toque, só impede o
 *  motor de gastar rechecks (dead-man) esperando a fila. */
export const ESTACIONAMENTO_NA_FILA_MS = 7 * 24 * 3600_000;

export interface DependenciasDaPonte {
  admin: SupabaseClient;
  /** Pool pg; lançar/ausente = fallback `job_queue`. Injetável para teste. */
  obterPool?: () => pg.Pool;
  enfileirar?: (pool: pg.Pool, input: EnqueueFilaB2BInput) => Promise<EnqueueFilaB2BResult>;
  completar?: typeof completeTurnForEnrollment;
  agora?: () => Date;
}

/** O toque vai para a fila B2B? Só `action`/`text` com UM texto fixo. */
export function deveIrParaFilaB2B(job: FollowupJobRequest): boolean {
  const p = job.payload;
  return (
    p.purpose === "send_message" &&
    p.node_type === "action" &&
    typeof p.fixed_body === "string" &&
    p.fixed_body.trim().length > 0 &&
    !p.fixed_media_url &&
    !p.template_id &&
    !p.prompt_hint &&
    !(p.fixed_variacoes && p.fixed_variacoes.length > 1)
  );
}

async function inserirJobQueue(admin: SupabaseClient, job: FollowupJobRequest): Promise<void> {
  const { error } = await admin.from("job_queue").insert({
    organization_id: job.organization_id,
    contact_id: job.contact_id,
    kind: "followup_turn",
    payload: job.payload,
  });
  if (error) throw new Error(error.message);
}

interface Resolucao {
  enrollment_lead_id: string | null;
  enrollment_conversation_id: string | null;
  fila_b2b_tenant_id: number | null;
  fila_b2b_campaign_id: string | null;
  fila_b2b_channel_session_id: string | null;
  fila_b2b_agent_id: string | null;
  campaign_status: string | null;
  campaign_agent_id: string | null;
  conversation_id: string | null;
  conversation_channel_session_id: string | null;
}

async function resolverDestino(pool: pg.Pool, job: FollowupJobRequest): Promise<Resolucao> {
  const boundaryConversationId = job.payload.service_boundary?.conversation_id ?? null;
  const { rows } = await pool.query<Resolucao>(
    `SELECT e.lead_id AS enrollment_lead_id,
            e.conversation_id AS enrollment_conversation_id,
            w.fila_b2b_tenant_id,
            w.fila_b2b_campaign_id,
            w.fila_b2b_channel_session_id,
            w.fila_b2b_agent_id,
            c.status AS campaign_status,
            c.config->>'agent_id' AS campaign_agent_id,
            conv.id AS conversation_id,
            conv.channel_session_id AS conversation_channel_session_id
       FROM public.followup_enrollments e
       LEFT JOIN LATERAL (
         SELECT fila_b2b_tenant_id, fila_b2b_campaign_id,
                fila_b2b_channel_session_id, fila_b2b_agent_id
           FROM public.webhook_sources
          WHERE organization_id = e.organization_id
            AND fila_b2b_tenant_id IS NOT NULL
          ORDER BY created_at ASC
          LIMIT 1
       ) w ON true
       LEFT JOIN public.prospecting_campaigns c
         ON c.id = w.fila_b2b_campaign_id AND c.organization_id = e.organization_id
       LEFT JOIN public.conversations conv
         ON conv.organization_id = e.organization_id
        AND conv.contact_id = e.contact_id
        AND conv.id = COALESCE(e.conversation_id, $3)
      WHERE e.organization_id = $1 AND e.id = $2`,
    [job.organization_id, job.payload.followup_enrollment_id, boundaryConversationId],
  );
  const row = rows[0];
  if (!row) throw new Error("fila_b2b_sem_inscricao");
  return row;
}

/** Lead: inscrição → demanda da fronteira → card mais recente do contato. */
async function resolverLead(
  pool: pg.Pool,
  job: FollowupJobRequest,
  resolucao: Resolucao,
): Promise<string> {
  if (resolucao.enrollment_lead_id) return resolucao.enrollment_lead_id;

  const boundary = job.payload.service_boundary;
  if (boundary?.demanda_id) {
    const { rows } = await pool.query<{ lead_id: string | null; contact_id: string | null }>(
      `SELECT lead_id, contact_id FROM public.demandas
        WHERE organization_id = $1 AND id = $2`,
      [job.organization_id, boundary.demanda_id],
    );
    const demanda = rows[0];
    if (demanda?.lead_id && demanda.contact_id === boundary.contact_id) return demanda.lead_id;
  }

  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM public.crm_leads
      WHERE organization_id = $1 AND contact_id = $2
      ORDER BY updated_at DESC
      LIMIT 1`,
    [job.organization_id, job.contact_id],
  );
  const leadId = rows[0]?.id;
  if (!leadId) throw new Error("fila_b2b_sem_lead");
  return leadId;
}

async function referenciaDaBaseLegal(
  pool: pg.Pool,
  tenantId: number,
  leadId: string,
  enrollmentId: string,
): Promise<string> {
  try {
    const { rows } = await pool.query<{ reference: string | null }>(
      `SELECT reference FROM public.prospecting_legal_bases
        WHERE tenant_id = $1 AND lead_id = $2 AND origin = 'site_gerado'`,
      [tenantId, leadId],
    );
    return rows[0]?.reference?.trim() || `followup-flow:${enrollmentId}`;
  } catch {
    return `followup-flow:${enrollmentId}`;
  }
}

async function estacionarInscricao(
  deps: DependenciasDaPonte,
  pool: pg.Pool,
  job: FollowupJobRequest,
  ate: Date,
): Promise<void> {
  // Prova de vida no dossiê + dead-man zerado. Best-effort: o item já está
  // na fila e o motor estaciona pelo retorno (adiarAte) mesmo se isto falhar
  // (assertServiceBoundary lança — catch obrigatório).
  try {
    const completar = deps.completar ?? completeTurnForEnrollment;
    await completar(
      createPgAdminClient(pool),
      job.organization_id,
      job.payload.followup_enrollment_id,
      job.payload.node_id,
      { kind: "deferred", until: ate, reason: "fila_b2b_aguardando_envio" },
    );
  } catch (err) {
    logger.warn("[fila-unica] estacionar inscrição falhou (best-effort)", {
      organization_id: job.organization_id,
      followup_enrollment_id: job.payload.followup_enrollment_id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Cria o `enqueueJob` único dos três TickDeps: toque de texto fixo do fluxo
 * vai para a fila B2B; todo o resto segue para `job_queue` como antes.
 */
export function criarEnqueueJobFollowup(
  deps: DependenciasDaPonte,
): (job: FollowupJobRequest) => Promise<EnqueueJobResult | void> {
  const agora = deps.agora ?? (() => new Date());
  const enfileirar = deps.enfileirar ?? enfileirarItemFilaB2B;

  return async (job) => {
    if (!deveIrParaFilaB2B(job)) {
      await inserirJobQueue(deps.admin, job);
      return;
    }

    let pool: pg.Pool;
    try {
      pool = (deps.obterPool ?? getRequestPool)();
    } catch {
      // Sem pool não há fila — mas o toque não morre: caminho antigo.
      await inserirJobQueue(deps.admin, job);
      return;
    }

    const resolucao = await resolverDestino(pool, job);
    const tenantId = resolucao.fila_b2b_tenant_id;
    const campaignId = resolucao.fila_b2b_campaign_id;
    if (!tenantId) throw new Error("fila_b2b_sem_tenant");
    if (!campaignId || !resolucao.campaign_status) throw new Error("fila_b2b_sem_campanha");
    if (resolucao.campaign_status === "completed") {
      throw new Error(`fila_b2b_campanha_encerrada:${resolucao.campaign_status}`);
    }
    const conversationId = resolucao.conversation_id;
    if (!conversationId) throw new Error("fila_b2b_sem_conversa");
    const channelSessionId =
      resolucao.fila_b2b_channel_session_id ?? resolucao.conversation_channel_session_id;
    if (!channelSessionId) throw new Error("fila_b2b_sem_canal");

    const leadId = await resolverLead(pool, job, resolucao);
    const enrollmentId = job.payload.followup_enrollment_id;
    // source_step_key distingue ocupações do mesmo nó (repeat) e é estável
    // no retry do MESMO passo — a colisão de chave entre toques (D8) some.
    const idempotencyKey = `followup-flow:${tenantId}:${enrollmentId}:${job.payload.source_step_key ?? job.payload.node_id}`;

    // Retry depois de um enqueue que já criou o item (resposta perdida):
    // o item existente É o toque — não criar outro nem falhar.
    const { rows: existentes } = await pool.query<{
      id: string;
      status: string;
      followup_enrollment_id: string | null;
    }>(
      `SELECT id, status, followup_enrollment_id FROM public.prospecting_queue_items
        WHERE idempotency_key = $1`,
      [idempotencyKey],
    );
    const existente = existentes[0];
    if (existente) {
      if (existente.status === "pending" || existente.status === "reserved") {
        const ate = new Date(agora().getTime() + ESTACIONAMENTO_NA_FILA_MS);
        await estacionarInscricao(deps, pool, job, ate);
        return { adiarAte: ate };
      }
      throw new Error(`fila_b2b_item_anterior_${existente.status}`);
    }

    const resultado = await enfileirar(pool, {
      organizationId: job.organization_id,
      tenantId,
      leadId,
      origin: "site_gerado",
      reference: await referenciaDaBaseLegal(pool, tenantId, leadId, enrollmentId),
      requestId: randomUUID(),
      campaignId,
      channelSessionId,
      agentId: resolucao.campaign_agent_id ?? resolucao.fila_b2b_agent_id,
      contactId: job.contact_id,
      conversationId,
      finalidade: "followup",
      nextSendAt: agora(),
      idempotencyKey,
      textoFixo: job.payload.fixed_body!,
      followupEnrollmentId: enrollmentId,
      followupNodeId: job.payload.node_id,
    });

    if (!resultado.created) {
      if (resultado.reason === "duplicate_idempotency_key") {
        const ate = new Date(agora().getTime() + ESTACIONAMENTO_NA_FILA_MS);
        await estacionarInscricao(deps, pool, job, ate);
        return { adiarAte: ate };
      }
      if (resultado.reason === "duplicate_lead_campaign_active") {
        // Item ativo do mesmo lead+campanha+contato: se é DESTA inscrição
        // (retry), o toque já está na fila; se é de outro dono (abordagem
        // ainda pendente), falhar com o motivo — o motor rearma com backoff
        // e tenta de novo quando o outro item sair.
        const { rows: ativos } = await pool.query<{ followup_enrollment_id: string | null }>(
          `SELECT followup_enrollment_id FROM public.prospecting_queue_items
            WHERE organization_id = $1 AND lead_id = $2 AND campaign_id = $3
              AND contact_id = $4 AND status IN ('pending', 'reserved')
            LIMIT 1`,
          [job.organization_id, leadId, campaignId, job.contact_id],
        );
        if (ativos[0]?.followup_enrollment_id === enrollmentId) {
          const ate = new Date(agora().getTime() + ESTACIONAMENTO_NA_FILA_MS);
          await estacionarInscricao(deps, pool, job, ate);
          return { adiarAte: ate };
        }
      }
      throw new Error(`fila_b2b_recusou:${resultado.reason ?? "desconhecido"}`);
    }

    // Base legal revogada nasce blocked_lgpd: item que nunca sai não pode
    // estacionar a inscrição — falha com o motivo (retry/backoff do motor).
    if (resultado.queueItemId) {
      const { rows: criado } = await pool.query<{ status: string }>(
        `SELECT status FROM public.prospecting_queue_items WHERE id = $1`,
        [resultado.queueItemId],
      );
      if (criado[0] && criado[0].status !== "pending") {
        throw new Error(`fila_b2b_item_${criado[0].status}`);
      }
    }

    const ate = new Date(agora().getTime() + ESTACIONAMENTO_NA_FILA_MS);
    await estacionarInscricao(deps, pool, job, ate);
    return { adiarAte: ate };
  };
}
