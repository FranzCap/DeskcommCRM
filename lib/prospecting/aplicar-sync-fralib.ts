/**
 * APLICAÇÃO DO SYNC FRALIB → CRM (dez/2026).
 *
 * Recebe o payload JÁ VALIDADO pelo schema de `tenant-config-fralib.ts` e:
 * 1. resolve tenant → org pela fonte de fila (desconhecido → erro, NADA
 *    aplicado — fail-closed);
 * 2. guarda a cópia por tenant em `fralib_tenant_settings` (upsert por
 *    `tenant_id`, com `updated_at` e a origem do payload);
 * 3. aplica os knobs: janela/ritmo/domingo/resposta em `channel_knobs`,
 *    teto + follow-up em `prospecting_campaigns.config` e a INTENÇÃO
 *    liga/desliga — sync nunca escreve `running` (porta única,
 *    `porta-da-campanha.ts`): `enabled=true` vira espera com marca e o
 *    tick liga quando o canal estiver de pé com número próprio;
 *    `enabled=false` é pausa do dono, sem marca, que nada desfaz.
 *
 * Cada seção é independente e reporta o que aconteceu em `aplicado`: uma
 * seção sem destino (ex.: schedule sem canal) não derruba as outras, mas
 * fica registrada — sync parcial silencioso seria pior que o erro.
 */
import type pg from "pg";

import { logger } from "@/lib/logger";
import {
  converterDiasBloqueadosParaProspeccao,
  resolverJanelaDeResposta,
  resolverTenantParaOrg,
  type PayloadSyncFralib,
} from "./tenant-config-fralib";

export class SyncFralibError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export type SecaoAplicada = "ok" | "sem_canal" | "sem_campanha" | "falhou";

export interface ResultadoSyncFralib {
  organizationId: string;
  campaignId: string | null;
  channelSessionId: string | null;
  aplicado: {
    copia: SecaoAplicada;
    janela: SecaoAplicada;
    resposta: SecaoAplicada;
    teto: SecaoAplicada;
    followup: SecaoAplicada;
    ligaDesliga: SecaoAplicada;
  };
}

type PoolQuery = Pick<pg.Pool, "query">;

function falhou(onde: string, err: unknown, ctx: Record<string, unknown>): void {
  logger.warn(`[sync-fralib] ${onde} — seção não aplicada`, {
    ...ctx,
    error: err instanceof Error ? err.message : String(err),
  });
}

/**
 * Aplica o sync. Lança `SyncFralibError` (404) só para tenant desconhecido —
 * antes de qualquer escrita. O resto é por seção (ver `ResultadoSyncFralib`).
 */
export async function aplicarSyncFralib(
  pool: PoolQuery,
  payload: PayloadSyncFralib,
): Promise<ResultadoSyncFralib> {
  const destino = await resolverTenantParaOrg(pool, payload.tenant_id);
  if (destino === null) {
    throw new SyncFralibError(
      "tenant_desconhecido",
      404,
      `tenant ${payload.tenant_id} sem fonte de fila no CRM`,
    );
  }
  const { organizationId, campaignId, channelSessionId } = destino;
  const ctx = { tenant_id: payload.tenant_id, organization_id: organizationId };
  const aplicado: ResultadoSyncFralib["aplicado"] = {
    copia: "falhou",
    janela: "falhou",
    resposta: "falhou",
    teto: "falhou",
    followup: "falhou",
    ligaDesliga: "falhou",
  };

  // 1. A cópia por tenant — a fonte que o agente e a fila leem depois.
  const copia = {
    tenantId: payload.tenant_id,
    ...(payload.agent !== undefined ? { agent: payload.agent } : {}),
    ...(payload.schedule !== undefined ? { schedule: payload.schedule } : {}),
    ...(payload.queue !== undefined ? { queue: payload.queue } : {}),
    origem: "sync_fralib",
  };
  try {
    await pool.query(
      `INSERT INTO public.fralib_tenant_settings (tenant_id, organization_id, payload, origem, updated_at)
       VALUES ($1, $2, $3::jsonb, 'sync_fralib', now())
       ON CONFLICT (tenant_id) DO UPDATE
         SET organization_id = EXCLUDED.organization_id,
             payload = EXCLUDED.payload,
             origem = EXCLUDED.origem,
             updated_at = now()`,
      [payload.tenant_id, organizationId, JSON.stringify(copia)],
    );
    aplicado.copia = "ok";
  } catch (err) {
    falhou("cópia do tenant", err, ctx);
  }

  // 2. Janela + ritmo + domingo + resposta em `channel_knobs` (por canal).
  // A janela efetiva é a do payload, senão a que já está no canal, senão 8–19h.
  const schedule = payload.schedule;
  const modo = payload.agent?.response_mode;
  if ((schedule !== undefined || modo !== undefined) && channelSessionId) {
    try {
      const atual = await pool.query<{
        window_start_hour: number | null;
        window_end_hour: number | null;
      }>(
        `SELECT window_start_hour, window_end_hour FROM public.channel_knobs
          WHERE organization_id = $1 AND channel_session_id = $2`,
        [organizationId, channelSessionId],
      );
      const linha = atual.rows?.[0];
      const inicio = schedule?.start_hour ?? linha?.window_start_hour ?? 8;
      const fim = schedule?.end_hour ?? linha?.window_end_hour ?? 19;
      const valores: unknown[] = [organizationId, channelSessionId];
      const campos: Array<[string, unknown]> = [];
      if (schedule?.start_hour !== undefined) campos.push(["window_start_hour", inicio]);
      if (schedule?.end_hour !== undefined) campos.push(["window_end_hour", fim]);
      if (schedule !== undefined) {
        // Dois controles separados (dez/2026): a prospecção vem SÓ de
        // blocked_days; a resposta, SÓ de work_sunday ("responder no
        // domingo"). Ausente = resposta segue ligada quando o domingo
        // está fora da prospecção (fallback pré-existente, não tocado
        // aqui); payloads da FraLib sempre mandam work_sunday.
        const dias = converterDiasBloqueadosParaProspeccao(schedule.blocked_days);
        const domingo = schedule.work_sunday ?? !dias.includes(0);
        campos.push(["prospeccao_dias", dias]);
        campos.push(["allow_sunday", domingo]);
      }
      if (payload.queue?.throttle_seconds !== undefined) {
        campos.push(["throttle_ms", payload.queue.throttle_seconds * 1000]);
      }
      if (payload.queue?.jitter_seconds !== undefined) {
        campos.push(["jitter_max_ms", payload.queue.jitter_seconds * 1000]);
      }
      if (modo !== undefined) {
        const janela = resolverJanelaDeResposta(modo, { inicio, fim });
        if (janela !== null && !janela.segurarParaHumano) {
          campos.push(["resposta_start_hour", janela.inicio]);
          campos.push(["resposta_end_hour", janela.fim]);
        } else if (janela !== null && janela.segurarParaHumano) {
          // `never`: janela de resposta VAZIA (0/0) — o turno adia sempre e
          // nunca responde; o aviso de janela fechada avisa o humano.
          campos.push(["resposta_start_hour", 0]);
          campos.push(["resposta_end_hour", 0]);
        }
      }
      if (campos.length === 0) {
        aplicado.janela = "ok";
        aplicado.resposta = "ok";
      } else {
        const nomes = campos.map(([nome]) => nome);
        const placeholders = campos.map((_, i) => `$${i + 3}`).join(", ");
        for (const [, valor] of campos) valores.push(valor);
        const updates = nomes.map((nome) => `${nome} = EXCLUDED.${nome}`).join(", ");
        await pool.query(
          `INSERT INTO public.channel_knobs (organization_id, channel_session_id, ${nomes.join(", ")})
           VALUES ($1, $2, ${placeholders})
           ON CONFLICT (organization_id, channel_session_id) DO UPDATE SET ${updates}`,
          valores,
        );
        aplicado.janela = "ok";
        aplicado.resposta = "ok";
      }
    } catch (err) {
      falhou("channel_knobs", err, ctx);
    }
  } else if (schedule !== undefined || modo !== undefined) {
    aplicado.janela = "sem_canal";
    aplicado.resposta = "sem_canal";
  } else {
    aplicado.janela = "ok";
    aplicado.resposta = "ok";
  }

  // 3. Campanha: teto + follow-up no `config`, INTENÇÃO liga/desliga.
  // Fail-closed: payload sem `enabled` NÃO muda o status.
  const queue = payload.queue;
  if (queue !== undefined && campaignId) {
    const patch: Record<string, unknown> = {};
    // Teto único por telefone: o sync grava intenção cortada em 15 —
    // valor velho (20/30) não vira teto maior que o da régua.
    if (queue.daily_limit !== undefined)
      patch.daily_limit = Math.max(1, Math.min(15, queue.daily_limit));
    if (queue.followup_days !== undefined) patch.followup_days = queue.followup_days;
    try {
      if (Object.keys(patch).length > 0) {
        await pool.query(
          `UPDATE public.prospecting_campaigns
              SET config = COALESCE(config, '{}'::jsonb) || $3::jsonb, updated_at = now()
            WHERE organization_id = $1 AND id = $2`,
          [organizationId, campaignId, JSON.stringify(patch)],
        );
      }
      aplicado.teto = "ok";
      aplicado.followup = "ok";
    } catch (err) {
      falhou("config da campanha", err, ctx);
    }
    if (queue.enabled !== undefined) {
      try {
        if (queue.enabled) {
          // INTENÇÃO de ligar: espera com marca (a porta do tick liga
          // quando o WhatsApp estiver WORKING com número próprio).
          // Campanha já `running` não é tocada; arquivada também não.
          await pool.query(
            `UPDATE public.prospecting_campaigns
                SET status = 'paused', pausada_por_falta_de_whatsapp = true,
                    updated_at = now()
              WHERE organization_id = $1 AND id = $2
                AND status IN ('paused', 'draft')
                AND coalesce(config->>'arquivada_em', '') = ''`,
            [organizationId, campaignId],
          );
        } else {
          // Pausa do dono: sem marca nenhuma — nenhuma automação desfaz.
          await pool.query(
            `UPDATE public.prospecting_campaigns
                SET status = 'paused', pausada_pela_janela = false,
                    pausada_por_falta_de_whatsapp = false, updated_at = now()
              WHERE organization_id = $1 AND id = $2
                AND status IN ('running', 'paused', 'draft')`,
            [organizationId, campaignId],
          );
        }
        aplicado.ligaDesliga = "ok";
      } catch (err) {
        falhou("status da campanha", err, ctx);
      }
    } else {
      aplicado.ligaDesliga = "ok";
    }
  } else if (queue !== undefined) {
    aplicado.teto = "sem_campanha";
    aplicado.followup = "sem_campanha";
    aplicado.ligaDesliga = "sem_campanha";
  } else {
    aplicado.teto = "ok";
    aplicado.followup = "ok";
    aplicado.ligaDesliga = "ok";
  }

  return { organizationId, campaignId, channelSessionId, aplicado };
}
