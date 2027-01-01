/**
 * PONTE DESKCOMM → KANBAN DA FRALIB (`leads.sdr_stage`, dez/2026).
 *
 * A cada evento do agente no WhatsApp, o CRM avisa a FraLib para mover o card
 * no kanban que o usuário vê (admin.html): `POST /api/leads/{id}/sdr-stage`
 * com o MESMO token do sync (`X-Fralib-Sync-Token`).
 *
 * Dicionário canônico de `sdr_stage` — NÃO inventar outros (são os que o
 * agrupamento do kanban reconhece; ver `mapa-kanban-correto.md` §2):
 * `pendente_wpp`, `hook`, `intro`, `f1`, `f2`, `qualificado`, `handoff`,
 * `negotiation`, `won`, `lost` — e `sem_whatsapp`, que o kanban SÓ reconhece
 * depois da PR do vocabulário no fralib-core (`sdr_stage_vocab.py`): até lá
 * a FraLib devolve 422 e a ponte só registra e segue (best-effort).
 *
 * Fail-closed, best-effort com rastro: evento sem tenant resolvido, sem
 * vínculo com o lead da FraLib ou com falha na chamada → log + retorno
 * `{ ok: false }`, NUNCA exceção, NUNCA derruba o envio ou a resposta.
 * A fila e a resposta não podem falhar por causa da ponte.
 */
import type pg from "pg";

import { env } from "@/lib/env";
import { logger } from "@/lib/logger";

/** Os únicos valores de `sdr_stage` que a ponte pode enviar. */
export const SDR_STAGES_CANONICOS = [
  "pendente_wpp",
  "hook",
  "intro",
  "f1",
  "f2",
  "qualificado",
  "handoff",
  "negotiation",
  "won",
  "lost",
  // H2O, Parte 5 — número sem WhatsApp: o stage sai desde já, mas a FraLib
  // só o aceita depois da PR do vocabulário (fralib-core); até lá, 422.
  "sem_whatsapp",
] as const;
export type SdrStageCanonica = (typeof SDR_STAGES_CANONICOS)[number];

export function ehStageCanonico(valor: string): valor is SdrStageCanonica {
  return (SDR_STAGES_CANONICOS as readonly string[]).includes(valor);
}

/** Passos do agente (`lead_state`, grafo fixo v0) → stage do kanban. */
export type PassoDoAgente =
  "new" | "contacted" | "qualifying" | "qualified" | "negotiating" | "won" | "lost";

/**
 * Mapeamento passo → stage. Decisão do usuário (03/dez): a primeira resposta
 * é julgada PELO MODELO DO AGENTE, com evidência, via o avanço do `lead_state`
 * no espelho — "oi" sem conteúdo não avança o passo e NADA move. Sem
 * julgamento humano nesse passo.
 *
 * - `contacted` → nada: o envio da abordagem NÃO muda o stage (o lead já
 *   nasce em FILA como `pendente_wpp`);
 * - `qualifying` → `intro` (engajamento inicial com evidência);
 * - `qualified` → `qualificado`;
 * - `negotiating` → `negotiation`;
 * - `won` → `won` (+ status `convertido`, no chamador);
 * - `lost` → NADA: perda por desinteresse continua exigindo motivo humano
 *   (trava do banco) — a ponte NÃO move para PERDIDOS nesse caso. Só o
 *   opt-out explícito move para `lost` (ver `notificarOptOutExplicito`).
 */
export function mapearPassoDoAgenteParaStage(passo: PassoDoAgente): SdrStageCanonica | null {
  switch (passo) {
    case "qualifying":
      return "intro";
    case "qualified":
      return "qualificado";
    case "negotiating":
      return "negotiation";
    case "won":
      return "won";
    default:
      return null;
  }
}

/** Evento da fila/resposta → stage (o que cada chamador da ponte usa). */
export type EventoDaPonte =
  | { tipo: "followup_enviado"; nextSendAt?: string | null }
  | { tipo: "avanço_do_lead_state"; passo: PassoDoAgente }
  | { tipo: "optout_explicito" }
  | { tipo: "handoff" }
  /** H2O, Parte 5 — o envio falhou porque o número não tem WhatsApp. */
  | { tipo: "numero_sem_whatsapp" }
  /** Sem telefone nenhum: perdido definitivo, fila avança sozinha. */
  | { tipo: "numero_sem_telefone" };

export interface StageParaEvento {
  stage: SdrStageCanonica;
  /** Status da FraLib que acompanha o stage, quando o movimento o exige. */
  status?: "convertido" | "descartado";
  nextSendAt?: string | null;
}

/**
 * Mapeamento evento → stage:
 * - follow-up enviado → `f1` (com `next_send_at` quando houver um próximo
 *   envio agendado — hoje o follow-up não agenda outro, então sai sem ele);
 * - avanço do `lead_state` com evidência → o stage do passo (ver acima);
 * - opt-out explícito do lead → `lost` + status `descartado` (decisão: opt-out
 *   vai para PERDIDOS);
 * - handoff → `handoff`.
 * - número sem WhatsApp → `lost` + status `descartado` (dono,
 *   31/dez/2026): perdido definitivo, nunca regenera nem reaborda o
 *   mesmo número.
 * Evento sem stage correspondente → `null` (nada a notificar).
 */
export function mapearEventoParaStage(evento: EventoDaPonte): StageParaEvento | null {
  switch (evento.tipo) {
    case "followup_enviado":
      return { stage: "f1", ...(evento.nextSendAt ? { nextSendAt: evento.nextSendAt } : {}) };
    case "avanço_do_lead_state": {
      const stage = mapearPassoDoAgenteParaStage(evento.passo);
      if (stage === null) return null;
      return { stage, ...(evento.passo === "won" ? { status: "convertido" as const } : {}) };
    }
    case "optout_explicito":
      return { stage: "lost", status: "descartado" };
    case "handoff":
      return { stage: "handoff" };
    case "numero_sem_whatsapp":
    case "numero_sem_telefone":
      return { stage: "lost", status: "descartado" };
  }
}

// ---------------------------------------------------------------------------
// Vínculo CRM → `leads.id` da FraLib
// ---------------------------------------------------------------------------

/**
 * O vínculo JÁ EXISTE na ingestão e não precisou de coluna nova: o evento
 * `site_ready` chega com `external_id = "fralib_lead_<id>"` (o `id` do lead
 * na FraLib) e o webhook o carimba no `crm_leads.external_id` (chave de
 * dedupe) e na `reference` da base legal do item da fila. Resolver = ler o
 * `external_id` do lead do CRM (ou a `reference` do item) e extrair o id.
 * Lead sem esse vínculo (ex.: hunter sem `site_ready`) → `null`: a ponte não
 * move nada, fail-closed.
 */
export function extrairFralibLeadId(valor: string | null | undefined): number | null {
  if (!valor) return null;
  const m = /^fralib_lead_(\d+)$/.exec(valor.trim());
  if (!m) return null;
  const id = Number(m[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

type PoolQuery = Pick<pg.Pool, "query">;

export interface VinculoFralib {
  tenantId: number;
  fralibLeadId: number;
}

/**
 * Resolve tenant + lead da FraLib para um lead do CRM. Tenta, nesta ordem:
 * 1. `crm_leads.external_id` do lead informado;
 * 2. `reference` do item da fila informado (`fralib_lead_<id>`);
 * 3. o lead mais recente do contato informado (`crm_leads.external_id`).
 * O tenant vem da fonte de fila da org. Qualquer falta → `null`.
 */
export async function resolverVinculoFralib(
  pool: PoolQuery,
  organizationId: string,
  input: { crmLeadId?: string | null; queueItemId?: string | null; contactId?: string | null },
): Promise<VinculoFralib | null> {
  try {
    const [fonte, lead, item, porContato] = await Promise.all([
      pool.query<{ fila_b2b_tenant_id: number | null }>(
        `SELECT fila_b2b_tenant_id FROM public.webhook_sources
          WHERE organization_id = $1 AND fila_b2b_tenant_id IS NOT NULL LIMIT 1`,
        [organizationId],
      ),
      input.crmLeadId
        ? pool.query<{ external_id: string | null }>(
            `SELECT external_id FROM public.crm_leads WHERE organization_id = $1 AND id = $2 LIMIT 1`,
            [organizationId, input.crmLeadId],
          )
        : Promise.resolve({ rows: [] as Array<{ external_id: string | null }> }),
      input.queueItemId
        ? pool.query<{ reference: string | null }>(
            `SELECT b.reference AS reference
               FROM public.prospecting_queue_items q
               JOIN public.prospecting_legal_bases b ON b.id = q.legal_basis_id
              WHERE q.organization_id = $1 AND q.id = $2 LIMIT 1`,
            [organizationId, input.queueItemId],
          )
        : Promise.resolve({ rows: [] as Array<{ reference: string | null }> }),
      input.contactId
        ? pool.query<{ external_id: string | null }>(
            `SELECT external_id FROM public.crm_leads
              WHERE organization_id = $1 AND contact_id = $2
              ORDER BY updated_at DESC LIMIT 1`,
            [organizationId, input.contactId],
          )
        : Promise.resolve({ rows: [] as Array<{ external_id: string | null }> }),
    ]);
    const tenantId = fonte.rows?.[0]?.fila_b2b_tenant_id;
    if (typeof tenantId !== "number") return null;
    const fralibLeadId =
      extrairFralibLeadId(lead.rows?.[0]?.external_id) ??
      extrairFralibLeadId(item.rows?.[0]?.reference) ??
      extrairFralibLeadId(porContato.rows?.[0]?.external_id);
    if (fralibLeadId === null) return null;
    return { tenantId, fralibLeadId };
  } catch (err) {
    logger.warn("[ponte-kanban] vínculo FraLib ilegível — ponte não move nada", {
      organization_id: organizationId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

// ---------------------------------------------------------------------------
// Envio (best-effort, nunca lança)
// ---------------------------------------------------------------------------

export interface NotificacaoPonteInput {
  tenantId: number;
  fralibLeadId: number;
  stage: SdrStageCanonica;
  status?: "convertido" | "descartado";
  nextSendAt?: string | null;
  reason?: string;
}

export type ResultadoPonte =
  | { ok: true }
  | {
      ok: false;
      motivo: "ponte_desligada" | "stage_invalido" | "sem_stage" | "falha_http" | "erro";
    };

export interface DepsPonte {
  /** Para testes: o `fetch` injetado. Default = `fetch` global. */
  fetchImpl?: typeof fetch;
  /** Para testes: base e token sem passar pelo `env`. */
  baseUrl?: string;
  token?: string;
}

function baseDaFralib(deps: DepsPonte): string {
  return (deps.baseUrl ?? env.FRALIB_BASE_URL ?? "").replace(/\/+$/, "");
}

function tokenDoSync(deps: DepsPonte): string {
  return deps.token ?? env.FRALIB_SYNC_TOKEN ?? "";
}

/**
 * `POST /api/leads/{id}/sdr-stage` na FraLib. Sem base ou sem token, a ponte
 * está DESLIGADA (deploy sem as envs) e devolve `{ ok: false }` sem tentar.
 * Stage fora do dicionário é recusado ANTES do HTTP. Timeout de 5s; qualquer
 * falha de rede ou HTTP não-2xx vira `{ ok: false }` com log — nunca exceção.
 */
export async function notificarStageParaFralib(
  input: NotificacaoPonteInput,
  deps: DepsPonte = {},
): Promise<ResultadoPonte> {
  const base = baseDaFralib(deps);
  const token = tokenDoSync(deps);
  if (!base || !token) return { ok: false, motivo: "ponte_desligada" };
  if (!ehStageCanonico(input.stage)) {
    logger.warn("[ponte-kanban] stage fora do dicionário — recusado antes do HTTP", {
      tenant_id: input.tenantId,
      fralib_lead_id: input.fralibLeadId,
      stage: input.stage,
    });
    return { ok: false, motivo: "stage_invalido" };
  }
  const fetchImpl = deps.fetchImpl ?? fetch;
  const corpo: Record<string, unknown> = {
    tenant_id: input.tenantId,
    sdr_stage: input.stage,
  };
  if (input.status !== undefined) corpo.status = input.status;
  if (input.nextSendAt) corpo.next_send_at = input.nextSendAt;
  if (input.reason) corpo.reason = input.reason;
  try {
    const res = await fetchImpl(`${base}/api/leads/${input.fralibLeadId}/sdr-stage`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Fralib-Sync-Token": token,
      },
      body: JSON.stringify(corpo),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      logger.warn("[ponte-kanban] FraLib recusou o stage — card não moveu", {
        tenant_id: input.tenantId,
        fralib_lead_id: input.fralibLeadId,
        stage: input.stage,
        http_status: res.status,
      });
      return { ok: false, motivo: "falha_http" };
    }
    return { ok: true };
  } catch (err) {
    logger.warn("[ponte-kanban] chamada à FraLib falhou — card não moveu", {
      tenant_id: input.tenantId,
      fralib_lead_id: input.fralibLeadId,
      stage: input.stage,
      error: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, motivo: "erro" };
  }
}

/**
 * Atalho para os ganchos: resolve o vínculo e notifica o stage do evento.
 * Sem vínculo ou sem stage para o evento → `{ ok: false }` silencioso
 * (não é falha: é "nada a mover"). Nunca lança.
 */
export async function notificarEventoDaPonte(
  pool: PoolQuery,
  organizationId: string,
  vinculo: { crmLeadId?: string | null; queueItemId?: string | null; contactId?: string | null },
  evento: EventoDaPonte,
  deps: DepsPonte = {},
): Promise<ResultadoPonte> {
  const mapeado = mapearEventoParaStage(evento);
  if (mapeado === null) return { ok: false, motivo: "sem_stage" };
  const resolvido = await resolverVinculoFralib(pool, organizationId, vinculo);
  if (resolvido === null) {
    logger.warn("[ponte-kanban] evento sem vínculo FraLib — card não moveu", {
      organization_id: organizationId,
      stage: mapeado.stage,
    });
    return { ok: false, motivo: "erro" };
  }
  const resultado = await notificarStageParaFralib(
    {
      tenantId: resolvido.tenantId,
      fralibLeadId: resolvido.fralibLeadId,
      stage: mapeado.stage,
      ...(mapeado.status !== undefined ? { status: mapeado.status } : {}),
      ...(mapeado.nextSendAt !== undefined ? { nextSendAt: mapeado.nextSendAt } : {}),
    },
    deps,
  );
  if (!resultado.ok) {
    logger.warn("[ponte-kanban] ponte falhou — fila/resposta seguem, card não moveu", {
      organization_id: organizationId,
      tenant_id: resolvido.tenantId,
      fralib_lead_id: resolvido.fralibLeadId,
      stage: mapeado.stage,
      motivo: resultado.motivo,
    });
  }
  return resultado;
}
