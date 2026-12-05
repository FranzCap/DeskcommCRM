/**
 * EVENTO SDR_CONFIG_UPDATED (FraLib → CRM, parte A do plano de 03/dez).
 *
 * Quando o tenant salva na tela Agentes / CONTROLE DO SDR, a FraLib empurra
 * a config para o webhook de entrada do CRM (`POST /api/v1/webhooks/in/[token]`,
 * o MESMO caminho do `site_ready`), com HMAC contra o segredo da fonte
 * (`webhook_sources.secret_encrypted`, header `x-deskcomm-signature`). O CRM
 * guarda a cópia por tenant em `fralib_tenant_settings` e o agente lê a
 * cópia — nunca o banco da FraLib direto.
 *
 * Contrato do evento:
 * ```
 * { "event": "sdr_config_updated",
 *   "tenant_id": 89,                       // id do usuário na FraLib
 *   "settings": { ... },                   // sdr_settings normalizado
 *   "updated_at": "2026-12-04T22:00:00Z" } // opcional
 * ```
 * `settings` aceita as DUAS formas que o admin produz:
 * - agrupada (a mesma do sync): `{ agent: {...}, schedule: {...} }`;
 * - plana (a saída do `normalize_sdr_settings`): `{ agent_name, base_mode,
 *   response_mode, objective, personality, custom_knowledge, learning_rules,
 *   handoff_triggers, start_hour, end_hour, blocked_days, work_sunday }`.
 * A chave `event` aceita o alias `evento` (o outro evento desta rota,
 * `site_generation_failed`, usa `evento`).
 *
 * O que NÃO entra por aqui (parte B, fora deste evento): `queue` (liga/
 * desliga, teto, ritmo, follow-up) é DESCARTADO — a fila continua sendo
 * comandada só pelo endpoint de sync. Chave desconhecida (ex.: uma
 * `denylist` que o tenant tentasse mandar) é descartada pelo Zod — a
 * denylist nativa nunca é tocada por este payload.
 *
 * A flag `ativo` NUNCA é escrita por este evento: na inserção ela nasce
 * `false` (default da migration 9524) e no conflito a coluna é preservada
 * (o upsert não a menciona) — nenhum evento liga o tenant sozinho. O
 * rollout é por ordem do dono, tenant a tenant (89 primeiro).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

import { logger } from "@/lib/logger";
import {
  schemaAgente,
  schemaSchedule,
  type ConfigTenantFralib,
  type OrigemCopiaTenant,
} from "./tenant-config-fralib";

export const NOME_EVENTO_SDR_CONFIG = "sdr_config_updated";
export const ORIGEM_EVENTO_SDR_CONFIG: OrigemCopiaTenant = "webhook_sdr_config";

/** Chaves planas do `sdr_settings` normalizado que viram `agent`. */
const CHAVES_PLANAS_AGENTE = [
  "agent_name",
  "base_mode",
  "response_mode",
  "objective",
  "personality",
  "custom_knowledge",
  "learning_rules",
  "handoff_triggers",
] as const;

/** Chaves planas do `sdr_settings` normalizado que viram `schedule`. */
const CHAVES_PLANAS_SCHEDULE = ["start_hour", "end_hour", "blocked_days", "work_sunday"] as const;

export interface EventoSdrConfigAtualizada {
  tenantId: number;
  agent?: ConfigTenantFralib["agent"];
  schedule?: ConfigTenantFralib["schedule"];
  updatedAt: string | null;
}

export type ParseEventoSdrConfig =
  | { ok: true; evento: EventoSdrConfigAtualizada }
  | { ok: false; motivo: string };

function escolherChaves(
  obj: Record<string, unknown>,
  chaves: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const chave of chaves) {
    if (obj[chave] !== undefined) out[chave] = obj[chave];
  }
  return out;
}

function eObjeto(valor: unknown): valor is Record<string, unknown> {
  return valor !== null && typeof valor === "object" && !Array.isArray(valor);
}

/**
 * Valida o payload do evento. Puro: sem I/O, testável sem banco.
 *
 * A ramificação na rota é pelo `event` (ou `evento`); este validador só roda
 * quando o nome já é `sdr_config_updated`. Campos que faltam não são
 * inventados: sem `tenant_id` ou sem `settings` não há destino e o evento é
 * recusado (422 na rota, nada gravado).
 */
export function parseEventoSdrConfigAtualizada(
  payload: Record<string, unknown>,
): ParseEventoSdrConfig {
  const nome = payload["event"] ?? payload["evento"];
  if (nome !== NOME_EVENTO_SDR_CONFIG) {
    return { ok: false, motivo: "evento_diferente" };
  }
  const tenantId = z.coerce.number().int().positive().safeParse(payload["tenant_id"]);
  if (!tenantId.success) return { ok: false, motivo: "tenant_id_ausente_ou_invalido" };
  const settings = payload["settings"];
  if (!eObjeto(settings)) return { ok: false, motivo: "settings_ausente_ou_invalido" };

  // `agent`: agrupado quando vem como objeto, senão as chaves planas.
  let agent: EventoSdrConfigAtualizada["agent"];
  if (eObjeto(settings["agent"])) {
    const parsed = schemaAgente.safeParse(settings["agent"]);
    if (!parsed.success) return { ok: false, motivo: "agent_invalido" };
    agent = parsed.data;
  } else {
    const plano = escolherChaves(settings, CHAVES_PLANAS_AGENTE);
    if (Object.keys(plano).length > 0) {
      const parsed = schemaAgente.safeParse(plano);
      if (!parsed.success) return { ok: false, motivo: "agent_invalido" };
      agent = parsed.data;
    }
  }

  // `schedule`: idem. A mesma trava do sync: fim precisa ser maior que início.
  let schedule: EventoSdrConfigAtualizada["schedule"];
  if (eObjeto(settings["schedule"])) {
    const parsed = schemaSchedule.safeParse(settings["schedule"]);
    if (!parsed.success) return { ok: false, motivo: "schedule_invalido" };
    schedule = parsed.data;
  } else {
    const plano = escolherChaves(settings, CHAVES_PLANAS_SCHEDULE);
    if (Object.keys(plano).length > 0) {
      const parsed = schemaSchedule.safeParse(plano);
      if (!parsed.success) return { ok: false, motivo: "schedule_invalido" };
      schedule = parsed.data;
    }
  }
  if (
    schedule?.start_hour !== undefined &&
    schedule?.end_hour !== undefined &&
    schedule.end_hour <= schedule.start_hour
  ) {
    return { ok: false, motivo: "end_hour_precisa_ser_maior_que_start_hour" };
  }

  const updatedAt =
    typeof payload["updated_at"] === "string" && payload["updated_at"].trim()
      ? payload["updated_at"].trim()
      : null;

  return {
    ok: true,
    evento: {
      tenantId: tenantId.data,
      ...(agent !== undefined ? { agent } : {}),
      ...(schedule !== undefined ? { schedule } : {}),
      updatedAt,
    },
  };
}

/**
 * Guarda a cópia por tenant (upsert por `tenant_id`).
 *
 * A org vem da FONTE (o webhook resolveu o path token) — nunca do corpo.
 * O `ativo` NÃO vai no upsert: na inserção nasce `false` (default da 9524)
 * e no conflito a coluna é preservada. Falha de escrita → `ok: false` e a
 * rota responde 500 sem fingir que guardou.
 */
export async function aplicarEventoSdrConfigAtualizada(
  admin: SupabaseClient,
  input: {
    organizationId: string;
    tenantId: number;
    evento: EventoSdrConfigAtualizada;
    requestId: string;
  },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const { organizationId, tenantId, evento, requestId } = input;
  const copia: ConfigTenantFralib = {
    tenantId,
    ...(evento.agent !== undefined ? { agent: evento.agent } : {}),
    ...(evento.schedule !== undefined ? { schedule: evento.schedule } : {}),
    origem: ORIGEM_EVENTO_SDR_CONFIG,
    ...(evento.updatedAt ? { updatedAt: evento.updatedAt } : {}),
  };
  const { error } = await admin.from("fralib_tenant_settings").upsert(
    {
      tenant_id: tenantId,
      organization_id: organizationId,
      payload: copia,
      origem: ORIGEM_EVENTO_SDR_CONFIG,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "tenant_id" },
  );
  if (error) {
    logger.warn("[webhook.in] evento sdr_config_updated não pôde guardar a cópia do tenant", {
      organization_id: organizationId,
      tenant_id: tenantId,
      request_id: requestId,
      error: error.message,
    });
    return { ok: false, error: error.message };
  }
  return { ok: true };
}
