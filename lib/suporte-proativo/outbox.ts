/**
 * Outbox do suporte proativo: receber o evento `site_generation_failed` da
 * FraLib e guardá-lo como tarefa pendente, sem criar lead nem conversa.
 *
 * O evento chega pelo webhook de entrada (`app/api/v1/webhooks/in/[token]`),
 * que já resolveu o tenant pela fonte (path_token, fonte confiável — nunca o
 * body) e já conferiu a assinatura. O que falta aqui é só: validar o evento,
 * resolver o lead quando ele existe no Deskcomm e enfileirar com dedup.
 *
 * Dedup em duas camadas (a do índice único é a rede de segurança da corrida):
 * 1. `external_id` exato — o reenvio do mesmo evento (retry da FraLib) não
 *    cria segunda tarefa; o índice `uniq_suporte_proativo_outbox_org_external`
 *    barra a corrida e o código trata o `23505`;
 * 2. 1 item por lead+erro a cada 24h — o mesmo lead falhando de novo (outro
 *    job, outro `external_id`) não gera segundo aviso no mesmo dia; o
 *    cooldown é do suporte proativo (desenho §1.3), não do webhook.
 */
import type pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";

import { COOLDOWN_POR_LEAD_ERRO_HORAS } from "./constantes";

export type EventoFalhaGeracao = {
  externalId: string;
  /** Número inteiro da FraLib (ex.: 89). Informativo: o tenant de verdade é a organização da fonte. */
  tenantId: number | null;
  /** uuid do lead NA FRALIB (não é o id do card no Deskcomm). */
  leadId: string | null;
  leadNome: string | null;
  telefoneTenant: string;
  erroTipo: string;
  erroCodigo: string | null;
  mensagemAmigavel: string | null;
  /** Quantas tentativas de geração a FraLib já fez (informativo). */
  tentativasGeracao: number | null;
  proximaTentativaEm: string | null;
};

export type EventoInvalido = { ok: false; motivo: string };
export type EventoValido = { ok: true; evento: EventoFalhaGeracao };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function texto(valor: unknown): string | null {
  return typeof valor === "string" && valor.trim() ? valor.trim() : null;
}

function numeroInteiro(valor: unknown): number | null {
  if (typeof valor === "number" && Number.isInteger(valor)) return valor;
  if (typeof valor === "string" && /^\d+$/.test(valor.trim())) return Number(valor.trim());
  return null;
}

function telefone(valor: unknown): string | null {
  const cru = texto(valor);
  if (!cru) return null;
  const digitos = cru.replace(/\D/g, "");
  // Telefone de tenant brasileiro com DDI: 12–13 dígitos. Sem ele não há
  // para onde o aviso ir — fail-closed, o evento não entra na outbox.
  return digitos.length >= 10 && digitos.length <= 15 ? digitos : null;
}

function dataIso(valor: unknown): string | null {
  const cru = texto(valor);
  if (!cru) return null;
  const ms = Date.parse(cru);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Valida o payload do evento. Puro: sem I/O, testável sem banco.
 *
 * O `site_ready` NÃO tem o campo `evento` — a ramificação no webhook é por
 * ele, e este validador só roda quando `payload.evento` já é
 * `"site_generation_failed"`. Campos que faltam não são inventados: sem
 * `telefone_tenant` não há destino e o evento é recusado (422 na rota).
 */
export function parseEventoFalhaGeracao(payload: Record<string, unknown>): EventoValido | EventoInvalido {
  const externalId = texto(payload["external_id"])?.slice(0, 255) ?? null;
  if (!externalId) return { ok: false, motivo: "external_id_ausente" };
  const telefoneTenant = telefone(payload["telefone_tenant"]);
  if (!telefoneTenant) return { ok: false, motivo: "telefone_tenant_ausente_ou_invalido" };
  const leadIdCru = texto(payload["lead_id"]);
  if (leadIdCru && !UUID_RE.test(leadIdCru)) return { ok: false, motivo: "lead_id_invalido" };
  return {
    ok: true,
    evento: {
      externalId,
      tenantId: numeroInteiro(payload["tenant_id"]),
      leadId: leadIdCru,
      leadNome: texto(payload["nome"])?.slice(0, 255) ?? null,
      telefoneTenant,
      erroTipo: texto(payload["erro_tipo"])?.slice(0, 120) ?? "outro",
      erroCodigo: texto(payload["erro_codigo"])?.slice(0, 120) ?? null,
      mensagemAmigavel: texto(payload["mensagem_amigavel"])?.slice(0, 1000) ?? null,
      tentativasGeracao: numeroInteiro(payload["tentativas"]),
      proximaTentativaEm: dataIso(payload["proxima_tentativa_em"]),
      // `credito_consumido` chega no payload mas NÃO é guardado nem citado:
      // o aviso nunca promete estorno (ver `mensagem.ts`).
    },
  };
}

/** O lead no Deskcomm que o `lead_id` da FraLib aponta, se existir. */
export async function buscarLeadPorIdFralib(
  admin: SupabaseClient,
  organizationId: string,
  leadIdFralib: string,
): Promise<{ id: string; contactId: string | null } | null> {
  // O card do `site_ready` nasce com `external_id = fralib_lead_<lead_id>` —
  // o `external_id` do evento de falha (`fralib_lead_<id>_falha_<job>`) é
  // OUTRO id e nunca casaria com o card. Por isso a busca é pelo id do
  // `site_ready`, não pelo do evento.
  const { data, error } = await admin
    .from("crm_leads")
    .select("id, contact_id")
    .eq("organization_id", organizationId)
    .eq("source", "webhook")
    .eq("external_id", `fralib_lead_${leadIdFralib}`)
    .limit(1)
    .maybeSingle();
  if (error) {
    logger.warn("[suporte-proativo] busca do lead por id da FraLib falhou", {
      organization_id: organizationId,
      error: error.message,
    });
    return null;
  }
  if (!data) return null;
  return { id: data.id as string, contactId: (data.contact_id as string | null) ?? null };
}

export type ResultadoEnfileiramento =
  | { inserido: true; id: string; duplicado: false }
  | { inserido: false; duplicado: true; motivo: "external_id" | "cooldown_24h"; id: string | null }
  | { inserido: false; duplicado: false; motivo: "sem_telefone"; id: null };

/**
 * Enfileira o aviso na outbox, com o dedup das duas camadas.
 *
 * `leadIdDoCard` é o id do card no CRM (ou null quando o lead não
 * existe aqui): é ele que o cooldown usa, e não o uuid da FraLib — dois
 * leads diferentes da FraLib nunca dividem um card, e o card é o que o
 * suporte vê na tela.
 */
export async function enfileirarAvisoErroGeracao(
  admin: SupabaseClient,
  input: {
    organizationId: string;
    evento: EventoFalhaGeracao;
    leadIdDoCard: string | null;
    requestId: string;
  },
): Promise<ResultadoEnfileiramento> {
  const { organizationId, evento, leadIdDoCard, requestId } = input;

  const { data: existente } = await admin
    .from("suporte_proativo_outbox")
    .select("id")
    .eq("organization_id", organizationId)
    .eq("external_id", evento.externalId)
    .limit(1)
    .maybeSingle();
  if (existente) {
    return { inserido: false, duplicado: true, motivo: "external_id", id: existente.id as string };
  }

  // Cooldown de 24h por lead+erro: item ainda vivo (pending/sending) ou já
  // enviado nas últimas 24h barra o segundo aviso do mesmo erro no mesmo
  // lead. `blocked`/`uncertain` NÃO barram: o tenant nunca foi avisado.
  if (leadIdDoCard) {
    const desde = new Date(Date.now() - COOLDOWN_POR_LEAD_ERRO_HORAS * 60 * 60 * 1000).toISOString();
    const { data: noCooldown } = await admin
      .from("suporte_proativo_outbox")
      .select("id")
      .eq("organization_id", organizationId)
      .eq("lead_id", leadIdDoCard)
      .eq("erro_tipo", evento.erroTipo)
      .in("status", ["pending", "sending", "sent"])
      .gt("created_at", desde)
      .limit(1)
      .maybeSingle();
    if (noCooldown) {
      return { inserido: false, duplicado: true, motivo: "cooldown_24h", id: noCooldown.id as string };
    }
  }

  const { data: criado, error } = await admin
    .from("suporte_proativo_outbox")
    .insert({
      organization_id: organizationId,
      tenant_id: evento.tenantId,
      external_id: evento.externalId,
      kind: "site_generation_failed",
      lead_id: leadIdDoCard,
      lead_nome: evento.leadNome,
      telefone_tenant: evento.telefoneTenant,
      erro_tipo: evento.erroTipo,
      erro_codigo: evento.erroCodigo,
      mensagem_amigavel: evento.mensagemAmigavel,
      proxima_tentativa_em: evento.proximaTentativaEm,
      status: "pending",
    })
    .select("id")
    .single();
  if (error) {
    // Corrida: o segundo INSERT simultâneo com o mesmo external_id cai no
    // índice único — é o mesmo desfecho do fast-path acima, sem 500.
    if (error.code === "23505") {
      const { data: vencedor } = await admin
        .from("suporte_proativo_outbox")
        .select("id")
        .eq("organization_id", organizationId)
        .eq("external_id", evento.externalId)
        .limit(1)
        .maybeSingle();
      return {
        inserido: false,
        duplicado: true,
        motivo: "external_id",
        id: (vencedor?.id as string | undefined) ?? null,
      };
    }
    logger.error("[suporte-proativo] insert na outbox falhou", {
      organization_id: organizationId,
      request_id: requestId,
      error: error.message,
    });
    throw new Error(`falha ao enfileirar aviso de erro de geração: ${error.message}`);
  }
  return { inserido: true, id: (criado as { id: string }).id, duplicado: false };
}

/**
 * Enfileira o aviso de TURNO SEM RESPOSTA na outbox (pg direto, não
 * Supabase — a escolta já tem o pool).
 *
 * Chamado pela escolta (`runAgentTurn`) quando um turno falhou DUAS vezes
 * seguidas ficando mudo (o caso Splash/Bella, 05/dez/2026): o trace `failed`
 * alimenta o relatório diário, mas o WhatsApp ao dono SÓ sai pela outbox —
 * nenhum código lê `agent_turn_traces` para avisar. É este enfileiramento
 * que faz o aviso existir.
 *
 * Dedup igual ao do erro de geração: `external_id` exato
 * (`turno_sem_resposta_<jobId>`) + cooldown de 24h por lead+erro
 * (`erro_tipo = 'turno_sem_resposta'`). O `kind` novo exige a migration
 * 9526 — o CHECK da tabela só aceitava `site_generation_failed`.
 *
 * O destino é resolvido aqui (não recebido pronto): o telefone do tenant
 * sai da sessão de canal do turno (`channel_sessions.phone_number`) — para o
 * tenant 2 é o 92 (o número do dono); para o 82, o número que o Rudinei
 * conectou. Sem telefone, fail-closed (não enfileira): sem destino não há
 * aviso. O nome do lead sai de `contacts` (só exibição); o tenant inteiro
 * sai de `fralib_tenant_settings` (informativo, null quando não há linha).
 * `leadId` é o uuid do contato no CRM (o `contact_id` do job): é ele que o
 * cooldown usa, e não o uuid da FraLib — a coluna não tem FK.
 */
export async function enfileirarAvisoTurnoSemResposta(
  pool: pg.Pool,
  input: {
    organizationId: string;
    jobId: string;
    leadId: string;
    channelSessionId: string | null;
    codigo: string;
    mensagem: string;
  },
): Promise<ResultadoEnfileiramento> {
  const externalId = `turno_sem_resposta_${input.jobId}`;

  const { rows: existentes } = await pool.query<{ id: string }>(
    `select id from suporte_proativo_outbox where organization_id = $1 and external_id = $2 limit 1`,
    [input.organizationId, externalId],
  );
  if (existentes[0] !== undefined) {
    return { inserido: false, duplicado: true, motivo: "external_id", id: existentes[0].id };
  }

  // Cooldown de 24h por lead+erro: item ainda vivo (pending/sending) ou já
  // enviado nas últimas 24h barra o segundo aviso do mesmo erro no mesmo
  // lead. `blocked`/`uncertain` NÃO barram: o tenant nunca foi avisado.
  const { rows: noCooldown } = await pool.query<{ id: string }>(
    `select id from suporte_proativo_outbox
      where organization_id = $1 and lead_id = $2 and erro_tipo = 'turno_sem_resposta'
        and status in ('pending', 'sending', 'sent')
        and created_at > now() - ($3 || ' hours')::interval
      limit 1`,
    [input.organizationId, input.leadId, String(COOLDOWN_POR_LEAD_ERRO_HORAS)],
  );
  if (noCooldown[0] !== undefined) {
    return { inserido: false, duplicado: true, motivo: "cooldown_24h", id: noCooldown[0].id };
  }

  const { rows: sessoes } = await pool.query<{ phone_number: string | null }>(
    `select phone_number from channel_sessions where organization_id = $1 and id = $2 limit 1`,
    [input.organizationId, input.channelSessionId],
  );
  const telefoneTenant = sessoes[0]?.phone_number ?? null;
  if (!telefoneTenant) {
    logger.warn("[suporte-proativo] turno sem resposta sem telefone do tenant — aviso não enfileirado", {
      organization_id: input.organizationId,
      job_id: input.jobId,
    });
    return { inserido: false, duplicado: false, motivo: "sem_telefone", id: null };
  }

  const { rows: contatos } = await pool.query<{ name: string | null }>(
    `select name from contacts where organization_id = $1 and id = $2 limit 1`,
    [input.organizationId, input.leadId],
  );
  const { rows: tenants } = await pool.query<{ tenant_id: number | null }>(
    `select tenant_id from fralib_tenant_settings where organization_id = $1 limit 1`,
    [input.organizationId],
  );

  try {
    const { rows: criados } = await pool.query<{ id: string }>(
      `insert into suporte_proativo_outbox
         (organization_id, tenant_id, external_id, kind, lead_id, lead_nome,
          telefone_tenant, erro_tipo, erro_codigo, mensagem_amigavel, status)
       values ($1, $2, $3, 'turno_sem_resposta', $4, $5, $6, 'turno_sem_resposta', $7, $8, 'pending')
       returning id`,
      [
        input.organizationId,
        tenants[0]?.tenant_id ?? null,
        externalId,
        input.leadId,
        contatos[0]?.name ?? null,
        telefoneTenant,
        input.codigo.slice(0, 120),
        input.mensagem.slice(0, 1000),
      ],
    );
    const criado = criados[0];
    if (criado === undefined) throw new Error("insert na outbox não devolveu id");
    return { inserido: true, id: criado.id, duplicado: false };
  } catch (err) {
    // Corrida: o segundo INSERT simultâneo com o mesmo external_id cai no
    // índice único — é o mesmo desfecho do fast-path acima, sem 500.
    if (err instanceof Error && (err as { code?: unknown }).code === "23505") {
      const { rows: vencedores } = await pool.query<{ id: string }>(
        `select id from suporte_proativo_outbox where organization_id = $1 and external_id = $2 limit 1`,
        [input.organizationId, externalId],
      );
      return {
        inserido: false,
        duplicado: true,
        motivo: "external_id",
        id: vencedores[0]?.id ?? null,
      };
    }
    logger.error("[suporte-proativo] insert do turno sem resposta na outbox falhou", {
      organization_id: input.organizationId,
      job_id: input.jobId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw new Error(
      `falha ao enfileirar aviso de turno sem resposta: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
