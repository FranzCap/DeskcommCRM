import { splitForSend } from "@/lib/agent-engine/agent/split-message";
import type pg from "pg";
import { randomUUID } from "node:crypto";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  assertServiceBoundarySupabase,
  readServiceBoundarySupabase,
} from "@/lib/atendimento/origem";
import { COLUNAS_DO_CONTATO, motivoDoVetoDoContato } from "./guard";
import { ProspectingError } from "./provider";
import { ehOperante, OrgNaoOperanteError } from "@/lib/organizacao/operante";
import { ehFreioPreventivoError } from "@/lib/channels/freio-preventivo-envio";
import { sendMessageHandler } from "@/app/api/v1/messages/_handler";
import {
  BONUS_PRIORIDADE_FOLLOWUP,
  PRIORIDADE_POR_ORIGEM,
  resolverAgenteDaFila,
  gerarIdempotencyKey,
  validarOrigemParaTenant,
  sortearIntervaloMensagemSegundos,
  sortearIntervaloComKnobs,
  sortearPausaLoteSegundos,
  sortearTamanhoLote,
  janelaEnvioAbertaSaoPaulo,
  calcularProximoEnvioNaJanela,
  calcularFollowUpNaJanela,
  DIAS_ENTRE_ABORDAGEM_E_FOLLOWUP,
  MOTIVO_LEAD_ANTIGO,
  MOTIVO_SEM_TELEFONE,
  MOTIVO_SEM_WHATSAPP,
  MOTIVO_WHATSAPP_NAO_CONFIRMADO,
  elegibilidadeWhatsappFila,
  VALIDADE_ABORDAGEM_DIAS,
  itemAbordagemExpirado,
  garantirMinutoESegundoDiferentes,
  type ChannelKnobsJanela,
  type OrigemFilaB2B,
  type FinalidadeFilaB2B,
} from "./fila-b2b-regras";
import { comporIndicacaoParaBrief, gerarAbordagemDaFila } from "./fila-b2b-abordagem";
import { gravarEstadoAngulo, gravarEstadoAnguloContato } from "./angulo-sdr";
import { recordSend } from "@/lib/agent-engine/pacing/store";
import { limiteDiarioEfetivoDaFila } from "./ritmo-da-esteira-fria";
import {
  completeTurnForEnrollment,
  createPgAdminClient,
  type TurnResult,
} from "@/lib/followup/turn-bridge";
import {
  carregarKnobsDaFila,
  garantirExperimentoSdr,
  lerConfigAgenteDaCampanha,
  lerFollowUpDiasDaCampanha,
  type KnobsDaFila,
} from "./tenant-config-fralib";
import { agenteDoEnqueue, agenteDoTick } from "./experimento-sdr";
import { notificarEventoDaPonte } from "./ponte-kanban-fralib";
import { consultaPelaConexao } from "./whatsapp";
import { marcarAbordadoNoKanban, registrarFollowUpEnviadoNoCard } from "./fila-b2b-kanban";
import {
  extrairLeadIdDoExternalId,
  resolverIdentidadeFralib,
  type IdentidadeFralib,
} from "./identidade-fralib";

/** `KnobsDaFila` → o shape de janela que as regras puras esperam. */
export function knobsDaFilaParaJanela(knobs: KnobsDaFila): ChannelKnobsJanela {
  return {
    window_start_hour: knobs.windowStartHour,
    window_end_hour: knobs.windowEndHour,
    allow_sunday: knobs.allowSunday,
    prospeccao_dias: knobs.prospeccaoDias,
  };
}

/**
 * Knobs da fila para o tick: a sessão do canal vem da fonte de fila da org
 * (ou do item, quando ele já foi reservado). Sem sessão ou sem linha em
 * `channel_knobs` valem os defaults de hoje (8–19h seg–sáb, 180–240s) —
 * nenhuma org muda de comportamento por não ter configurado nada.
 */
export async function carregarKnobsDaFilaParaTick(
  pool: pg.Pool,
  organizationId: string,
  channelSessionId?: string | null,
): Promise<KnobsDaFila> {
  let sessao = channelSessionId ?? null;
  if (!sessao) {
    try {
      const { rows } = await pool.query<{ fila_b2b_channel_session_id: string | null }>(
        `SELECT fila_b2b_channel_session_id FROM public.webhook_sources
          WHERE organization_id = $1 AND fila_b2b_channel_session_id IS NOT NULL LIMIT 1`,
        [organizationId],
      );
      sessao = rows?.[0]?.fila_b2b_channel_session_id ?? null;
    } catch {
      sessao = null;
    }
  }
  return carregarKnobsDaFila(pool, organizationId, sessao);
}

/** Registra o rastro da ponte no `prospecting_queue_events` (best-effort). */
async function registrarRastroDaPonte(
  pool: pg.Pool,
  organizationId: string,
  queueItemId: string,
  requestId: string,
  enviada: boolean,
  stage: string,
): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO public.prospecting_queue_events (organization_id, queue_item_id, event_type, request_id, payload)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [
        organizationId,
        queueItemId,
        enviada ? "ponte_kanban_enviada" : "ponte_kanban_falhou",
        requestId,
        JSON.stringify({ stage }),
      ],
    );
  } catch {
    // O rastro não pode derrubar o envio — o log da ponte já registrou.
  }
}

/**
 * FILA ÚNICA (PR 4) — retorno da fila para a inscrição do fluxo.
 *
 * Best-effort SEMPRE: o desfecho do item (enviado/adiado/falho) já está
 * gravado quando isto roda; derrubar o tick por causa do retorno trocaria um
 * dado inconsistente por um envio perdido. Falha vira log + evento na fila.
 * `createPgAdminClient(pool)` é o adapter certo (o tick fala pg puro);
 * `assertServiceBoundary` lança — daí o catch obrigatório.
 *
 * Semântica dos kinds (divergências 3/4 da exploração):
 * - `sent`: avança a inscrição para o próximo nó (match_reply estaciona em
 *   waiting_reply no tick seguinte do motor, não aqui).
 * - `deferred`: estaciona sem gastar o dead-man enquanto o item espera
 *   janela/teto/lote/campanha.
 * - `skipped`: CANCELA a inscrição inteira — só para falha DEFINITIVA do
 *   item (decisão consciente: cadência com item morto não continua).
 *   `cancelled/followup_respondido` NÃO chama isto: o inbound já move a
 *   inscrição pelo caminho dele.
 */
async function retornarAoFluxo(
  pool: pg.Pool,
  item: {
    id: string;
    organization_id: string;
    followup_enrollment_id?: string | null;
    followup_node_id?: string | null;
  },
  result: TurnResult,
  requestId: string,
): Promise<void> {
  if (!item.followup_enrollment_id || !item.followup_node_id) return;
  try {
    await completeTurnForEnrollment(
      createPgAdminClient(pool),
      item.organization_id,
      item.followup_enrollment_id,
      item.followup_node_id,
      result,
    );
  } catch (err) {
    const motivo = err instanceof Error ? err.message : String(err);
    logger.warn("[fila-b2b] retorno ao fluxo falhou (best-effort)", {
      organization_id: item.organization_id,
      queue_item_id: item.id,
      followup_enrollment_id: item.followup_enrollment_id,
      kind: result.kind,
      error: motivo,
    });
    await pool
      .query(
        `INSERT INTO public.prospecting_queue_events (organization_id, queue_item_id, event_type, request_id, payload)
         VALUES ($1, $2, 'followup_feedback_falhou', $3, $4::jsonb)`,
        [
          item.organization_id,
          item.id,
          requestId,
          JSON.stringify({
            kind: result.kind,
            enrollment_id: item.followup_enrollment_id,
            erro: motivo,
          }),
        ],
      )
      .catch(() => {});
  }
}

export interface EnqueueFilaB2BInput {
  organizationId: string;
  tenantId: number;
  leadId: string;
  origin: OrigemFilaB2B;
  reference: string;
  requestId: string;
  campaignId?: string | null;
  channelSessionId?: string | null;
  agentId?: string | null;
  contactId?: string | null;
  conversationId?: string | null;
  siteUrl?: string | null;
  finalidade?: FinalidadeFilaB2B;
  /** Quando o item pode sair (follow-up: 2 dias depois do envio, na janela). */
  nextSendAt?: Date | null;
  /** Contexto da indicação (origem contato_indicado): quem passou, onde, em qual mensagem. */
  indicacao?: Record<string, unknown> | null;
  /** Chave de idempotência explícita — a indicação usa a determinística `indicacao:{tenant}:{lead}:{telefone}`. */
  idempotencyKey?: string | null;
  /** Legado do fluxo: aceito por compatibilidade, nunca gravado/enviado/injetado. Quem escreve é o agente. */
  textoFixo?: string | null;
  followupEnrollmentId?: string | null;
  followupNodeId?: string | null;
  /**
   * Id do lead na FraLib (`leads.id`), quando o item é de lead FraLib.
   * Com ele (ou com `reference = fralib_lead_<id>`), o nascimento carimba
   * o card: `external_id = fralib_lead_<id>` + `custom_fields.fralib_lead_id`.
   * Sem carimbo o item nasce `sem_identidade_lead` no vigia (28/dez).
   */
  fralibLeadId?: string | null;
}

export interface EnqueueFilaB2BResult {
  created: boolean;
  queueItemId: string | null;
  legalBasisId: string | null;
  reason?: string;
}

export interface ReservedQueueItem {
  id: string;
  organization_id: string;
  tenant_id: number;
  lead_id: string;
  origin: OrigemFilaB2B;
  finalidade: FinalidadeFilaB2B;
  priority: number;
  campaign_id: string | null;
  channel_session_id: string | null;
  agent_id: string | null;
  contact_id: string | null;
  conversation_id: string | null;
  site_url: string | null;
  external_id: string | null;
  /** Referência da base legal LGPD (para o follow-up reusar a mesma). */
  reference: string | null;
  /** Contexto da indicação (origem contato_indicado), como gravado no item. */
  indicacao: Record<string, unknown> | null;
  attempts: number;
  texto_fixo?: string | null;
  followup_enrollment_id?: string | null;
  followup_node_id?: string | null;
  created_at?: string | Date | null;
}

export interface SendBatchState {
  id: string;
  batchNumber: number;
  messagesInBatch: number;
  targetBatchSize: number;
  pauseUntil: Date | null;
  nextSendAt: Date | null;
  status: "active" | "paused" | "completed";
}

/**
 * CHECAGEM NA INGESTÃO (H2O, Parte 4): o telefone do contato tem WhatsApp?
 *
 * O Caio qualifica e valida se o número fixo tem ou não WhatsApp; o hunter
 * traz dados brutos — e o número que não tem WhatsApp nem entra na fila.
 * Pergunta ao canal (`numeroTemConta`, tri-state) pelo telefone de
 * `contacts.phone_number` e pela sessão do item. Fila só de WhatsApp
 * confirmado (dono, 01/jan/2027): `true` grava
 * `contacts.phone_whatsapp='sim'` (elegível), `false` grava `'nao'` e
 * recusa como perdido definitivo, sem telefone recusa como perdido
 * definitivo, e `null` ("não deu para saber") entra `nao_sei` mas NÃO
 * é reservado — a varredura confirma depois, sem travar os próximos.
 *
 * A pergunta sai pela porta do seam (`consultaPelaConexao`, em
 * `./whatsapp`): ela carrega a sessão da org pelo id, resolve o
 * identificador dela no canal e pede o adapter que sabe perguntar — sem
 * nomear o provider aqui (a cerca de canal reprova o import direto do
 * adapter). De quebra, corrige o `sessionRef`: antes ia o id da sessão
 * (UUID), que o canal não conhece — agora vai o nome da sessão resolvido.
 */
interface ChecagemWhatsappContato {
  telefone: string | null;
  phoneWhatsapp: string | null;
  temConta: boolean | null;
  /** Leitura do contato falhou: não é "sem telefone", é inconclusivo. */
  erroLeitura?: boolean;
}

async function checarWhatsappDoContato(
  pool: pg.Pool,
  organizationId: string,
  contactId: string,
  channelSessionId: string | null,
): Promise<ChecagemWhatsappContato> {
  try {
    const contato = await pool.query<{
      phone_number: string | null;
      phone_whatsapp: string | null;
    }>(
      `SELECT phone_number, phone_whatsapp FROM public.contacts
        WHERE organization_id = $1 AND id = $2 LIMIT 1`,
      [organizationId, contactId],
    );
    const telefone = contato.rows[0]?.phone_number?.trim() || null;
    const phoneWhatsapp = contato.rows[0]?.phone_whatsapp ?? null;
    if (!telefone || !channelSessionId) {
      return { telefone, phoneWhatsapp, temConta: null };
    }
    const consultar = await consultaPelaConexao(pool, organizationId, channelSessionId);
    if (!consultar) return { telefone, phoneWhatsapp, temConta: null };
    return { telefone, phoneWhatsapp, temConta: await consultar(telefone) };
  } catch {
    // Transporte fora ou contato ilegível: "não deu para saber", nunca "não tem".
    return { telefone: null, phoneWhatsapp: null, temConta: null, erroLeitura: true };
  }
}

async function gravarPhoneWhatsapp(
  pool: pg.Pool,
  organizationId: string,
  contactId: string,
  valor: "sim" | "nao" | "nao_sei",
): Promise<void> {
  await pool
    .query(
      `UPDATE public.contacts SET phone_whatsapp = $3, updated_at = now()
        WHERE organization_id = $1 AND id = $2`,
      [organizationId, contactId, valor],
    )
    .catch(() => {});
}

/**
 * Ingere um item na Fila B2B de forma transacional e idempotente:
 * 1) valida isolamento de tenant (somente Tenant 2 aceita hunter_b2b);
 * 2) registra base legal LGPD (legitimo_interesse) na mesma transação;
 * 3) insere em prospecting_queue_items com ON CONFLICT (idempotency_key) DO NOTHING;
 * 4) grava trilha de auditoria em prospecting_queue_events.
 */
export async function enfileirarItemFilaB2B(
  pool: pg.Pool,
  input: EnqueueFilaB2BInput,
): Promise<EnqueueFilaB2BResult> {
  const startedAt = Date.now();
  if (!validarOrigemParaTenant(input.tenantId, input.origin)) {
    logger.warn("[fila-b2b] origem rejeitada para tenant", {
      request_id: input.requestId,
      tenant_id: input.tenantId,
      organization_id: input.organizationId,
      origin: input.origin,
      etapa: "ingestao",
      duracao_ms: Date.now() - startedAt,
      status: "rejected_tenant_origin",
    });
    return {
      created: false,
      queueItemId: null,
      legalBasisId: null,
      reason: "tenant_origin_forbidden",
    };
  }

  // IDENTIDADE FRALIB (28/dez): `fralibLeadId` explícito ou a referência
  // canônica `fralib_lead_<id>` identificam o lead; divergência entre os
  // dois recusa o nascimento (fail-closed), nunca estaciona depois.
  const resolucaoIdentidade = resolverIdentidadeFralib({
    externalId: input.reference,
    fralibLeadId: input.fralibLeadId,
  });
  if (!resolucaoIdentidade.ok) {
    logger.warn("[fila-b2b] identidade FraLib divergente; item recusado", {
      request_id: input.requestId,
      tenant_id: input.tenantId,
      organization_id: input.organizationId,
      origin: input.origin,
      etapa: "ingestao",
      status: "rejected_identidade_divergente",
    });
    return {
      created: false,
      queueItemId: null,
      legalBasisId: null,
      reason: "identidade_lead_divergente",
    };
  }
  const identidadeFralib: IdentidadeFralib | null =
    input.origin === "site_gerado" ? resolucaoIdentidade.identidade : null;

  const finalidade: FinalidadeFilaB2B = input.finalidade ?? "abordagem_inicial";
  const idempotencyKey =
    input.idempotencyKey ??
    gerarIdempotencyKey(input.tenantId, input.origin, input.leadId, finalidade);
  // Follow-up passa primeiro (fila única, item 3): o bônus vale para todo
  // follow-up — o da fila e o do fluxo — quando disputa o mesmo dia e o
  // mesmo teto com uma abordagem. Itens já enfileirados não ganham o bônus
  // retroativamente, só os novos.
  const priority =
    PRIORIDADE_POR_ORIGEM[input.origin] +
    (finalidade === "followup" ? BONUS_PRIORIDADE_FOLLOWUP : 0);

  // O AGENTE VEM DA CAMPANHA (conserto multi-tenant): o SDR é o do próprio
  // tenant (`config.agent_id` da campanha do item); sem agente na campanha,
  // cai para o mapa fixo por origem. O agentId do chamador continua sem
  // mandar — a origem e a campanha decidem (foi assim que os 240 hunter
  // nasceram como SDR).
  const configCampanha = input.campaignId
    ? await lerConfigAgenteDaCampanha(pool, input.organizationId, input.campaignId)
    : { agentId: null, experimento: null };
  const agenteDaCampanha = configCampanha.agentId;
  // EXPERIMENTO A/B (22/dez): só site_gerado sorteia, estável por contato;
  // follow-up herda o braço do item inicial. A primeira abordagem garante o
  // clone B (provisiona/religa); desligado na config, não religa.
  let experimento = configCampanha.experimento;
  if (
    input.origin === "site_gerado" &&
    finalidade === "abordagem_inicial" &&
    !experimento &&
    input.campaignId
  ) {
    experimento = await garantirExperimentoSdr(
      pool,
      input.organizationId,
      input.campaignId,
      input.tenantId,
    );
  }
  const agenteResolvido = resolverAgenteDaFila(agenteDaCampanha, input.origin);
  const alocacao = agenteDoEnqueue({
    origin: input.origin,
    finalidade,
    agenteResolvido,
    agenteInformado: input.agentId ?? null,
    experimento,
    organizationId: input.organizationId,
    contactId: input.contactId ?? null,
    leadId: input.leadId,
  });
  const agentId = alocacao.agentId;
  const varianteSdr = alocacao.variante;
  if (agentId === null) {
    logger.warn("[fila-b2b] origem sem agente; item recusado", {
      request_id: input.requestId,
      tenant_id: input.tenantId,
      organization_id: input.organizationId,
      origin: input.origin,
      etapa: "ingestao",
      duracao_ms: Date.now() - startedAt,
      status: "rejected_origin_without_agent",
    });
    return { created: false, queueItemId: null, legalBasisId: null, reason: "origem_sem_agente" };
  }
  if (input.agentId && input.agentId !== agentId && !varianteSdr) {
    logger.warn("[fila-b2b] agentId do chamador ignorado; vale o resolvido", {
      request_id: input.requestId,
      tenant_id: input.tenantId,
      organization_id: input.organizationId,
      origin: input.origin,
      etapa: "ingestao",
      agente_informado: input.agentId,
      agente_resolvido: agentId,
    });
  }

  // CHECAGEM NA INGESTÃO — FILA SÓ DE WHATSAPP CONFIRMADO (dono,
  // 01/jan/2027): sem contato/sem telefone e número sem WhatsApp são
  // perdido definitivo — recusados aqui, ANTES da transação, sem base
  // legal e sem item, com aviso à FraLib pela ponte (lost +
  // descartado). Confirmado grava phone_whatsapp='sim' (elegível).
  // Inconclusivo (consulta indisponível/sem sessão) entra 'nao_sei'
  // mas a reserva só pega 'sim': não aborda nem trava os próximos, e
  // a varredura confirma depois.
  if (!input.contactId) {
    logger.warn("[fila-b2b] item sem contato; recusado na ingestão", {
      request_id: input.requestId,
      tenant_id: input.tenantId,
      organization_id: input.organizationId,
      origin: input.origin,
      etapa: "ingestao",
      duracao_ms: Date.now() - startedAt,
      status: "rejected_sem_telefone",
    });
    void notificarEventoDaPonte(
      pool,
      input.organizationId,
      { crmLeadId: input.leadId },
      { tipo: "numero_sem_telefone" },
    ).catch(() => {});
    return { created: false, queueItemId: null, legalBasisId: null, reason: "sem_telefone" };
  }
  {
    const checagem = await checarWhatsappDoContato(
      pool,
      input.organizationId,
      input.contactId,
      input.channelSessionId ?? null,
    );
    if (!checagem.erroLeitura && !checagem.telefone?.replace(/\D/g, "")) {
      logger.warn("[fila-b2b] contato sem telefone; item recusado na ingestão", {
        request_id: input.requestId,
        tenant_id: input.tenantId,
        organization_id: input.organizationId,
        origin: input.origin,
        etapa: "ingestao",
        duracao_ms: Date.now() - startedAt,
        status: "rejected_sem_telefone",
      });
      void notificarEventoDaPonte(
        pool,
        input.organizationId,
        { crmLeadId: input.leadId, contactId: input.contactId },
        { tipo: "numero_sem_telefone" },
      ).catch(() => {});
      return { created: false, queueItemId: null, legalBasisId: null, reason: "sem_telefone" };
    }
    if (checagem.temConta === true) {
      await gravarPhoneWhatsapp(pool, input.organizationId, input.contactId, "sim");
    } else if (
      checagem.temConta === false ||
      (!input.channelSessionId && checagem.phoneWhatsapp === "nao")
    ) {
      await gravarPhoneWhatsapp(pool, input.organizationId, input.contactId, "nao");
      logger.warn("[fila-b2b] telefone sem WhatsApp; item recusado na ingestão", {
        request_id: input.requestId,
        tenant_id: input.tenantId,
        organization_id: input.organizationId,
        origin: input.origin,
        etapa: "ingestao",
        duracao_ms: Date.now() - startedAt,
        status: "rejected_sem_whatsapp",
      });
      void notificarEventoDaPonte(
        pool,
        input.organizationId,
        { crmLeadId: input.leadId, contactId: input.contactId },
        { tipo: "numero_sem_whatsapp" },
      ).catch(() => {});
      return { created: false, queueItemId: null, legalBasisId: null, reason: "sem_whatsapp" };
    } else if (checagem.phoneWhatsapp !== "sim") {
      await gravarPhoneWhatsapp(pool, input.organizationId, input.contactId, "nao_sei");
    }
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Carimbo da identidade no card, na MESMA transação do item: card sem
    // marca ganha as duas; card com marca divergente recusa o item.
    // `external_id` só é gravado se estiver vazio e nenhum outro card da
    // mesma (org, source) já tiver a marca (índice único) — card duplicado
    // do mesmo lead fica só com `fralib_lead_id`, que é o que o vigia lê.
    if (identidadeFralib) {
      const card = await client.query<{
        external_id: string | null;
        fralib_lead_id: string | null;
      }>(
        `SELECT external_id, custom_fields->>'fralib_lead_id' AS fralib_lead_id
           FROM public.crm_leads
          WHERE organization_id = $1 AND id::text = $2
          FOR UPDATE`,
        [input.organizationId, input.leadId],
      );
      const existente = card.rows[0];
      if (existente) {
        const doExternal = extrairLeadIdDoExternalId(existente.external_id);
        if (
          (doExternal && doExternal !== identidadeFralib.fralibLeadId) ||
          (existente.fralib_lead_id && existente.fralib_lead_id !== identidadeFralib.fralibLeadId)
        ) {
          await client.query("ROLLBACK");
          return {
            created: false,
            queueItemId: null,
            legalBasisId: null,
            reason: "identidade_lead_divergente",
          };
        }
        await client.query(
          `UPDATE public.crm_leads
              SET external_id = CASE
                    WHEN external_id IS NOT NULL THEN external_id
                    WHEN EXISTS (
                      SELECT 1 FROM public.crm_leads outro
                       WHERE outro.organization_id = crm_leads.organization_id
                         AND outro.source = crm_leads.source
                         AND outro.external_id = $3
                         AND outro.id <> crm_leads.id
                    ) THEN external_id
                    ELSE $3
                  END,
                  custom_fields = jsonb_set(
                    COALESCE(custom_fields, '{}'::jsonb),
                    '{fralib_lead_id}',
                    to_jsonb($4::text)
                  ),
                  updated_at = now()
            WHERE organization_id = $1 AND id::text = $2`,
          [
            input.organizationId,
            input.leadId,
            identidadeFralib.externalId,
            identidadeFralib.fralibLeadId,
          ],
        );
      }
    }

    const basisRes = await client.query<{ id: string; revoked_at: string | null }>(
      `INSERT INTO public.prospecting_legal_bases (
         organization_id, tenant_id, lead_id, origin, type, reference
       ) VALUES ($1, $2, $3, $4, 'legitimo_interesse', $5)
       ON CONFLICT (tenant_id, lead_id, origin)
       DO UPDATE SET reference = EXCLUDED.reference
       RETURNING id, revoked_at::text`,
      [input.organizationId, input.tenantId, input.leadId, input.origin, input.reference],
    );
    const legalBasis = basisRes.rows[0];
    if (!legalBasis) {
      await client.query("ROLLBACK");
      return {
        created: false,
        queueItemId: null,
        legalBasisId: null,
        reason: "legal_basis_missing",
      };
    }

    const initialStatus = legalBasis.revoked_at ? "blocked_lgpd" : "pending";

    // DEDUPE POR (org, lead, campanha, contato) — lição do I9 duplicado: a chave de
    // idempotência mudou de formato entre a entrega original (`fralib-real-…`)
    // e o reenvio (`2:site_gerado:…`), e o `ON CONFLICT (idempotency_key)` não
    // viu que era o mesmo lead na mesma campanha. Um item ainda ATIVO
    // (pending/reserved — vai ser enviado) para o mesmo lead+campaign barra
    // o segundo enqueue, qualquer que seja o formato da chave. `failed` e
    // `sent` NÃO barram: um item falho pode ser reenfileirado depois do
    // conserto, e um enviado pode ganhar outra abordagem (finalidade
    // diferente) — esses seguem dedupando só pela chave.
    //
    // O contato entra no dedupe por causa do indicado: o item do João tem o
    // MESMO lead e a MESMA campanha do item original — sem o contato, ele
    // seria recusado com `duplicate_lead_campaign_active`. Para site_gerado e
    // hunter_b2b cada lead tem um só contato, então o comportamento deles não
    // muda na prática. Linhas antigas com `contact_id` NULL nunca bloqueiam
    // um indicado (`=` com NULL não casa) — aceitável: o bloqueio que importa
    // é o do item do próprio indicado, que sempre tem `contact_id`.
    if (input.campaignId) {
      const ativo = await client.query<{ id: string }>(
        `SELECT id FROM public.prospecting_queue_items
           WHERE organization_id = $1 AND lead_id = $2 AND campaign_id = $3
             AND contact_id = $4
             AND status IN ('pending', 'reserved')
           LIMIT 1`,
        [input.organizationId, input.leadId, input.campaignId, input.contactId ?? null],
      );
      if (ativo.rows.length > 0) {
        await client.query("COMMIT");
        return {
          created: false,
          queueItemId: null,
          legalBasisId: legalBasis.id,
          reason: "duplicate_lead_campaign_active",
        };
      }
    }

    const itemRes = await client.query<{ id: string }>(
      `INSERT INTO public.prospecting_queue_items (
         organization_id, tenant_id, lead_id, origin, finalidade, priority, status,
         campaign_id, channel_session_id, agent_id, contact_id, conversation_id,
         site_url, legal_basis_id, idempotency_key, next_send_at, indicacao,
         texto_fixo, followup_enrollment_id, followup_node_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::jsonb, $18, $19, $20)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id`,
      [
        input.organizationId,
        input.tenantId,
        input.leadId,
        input.origin,
        finalidade,
        priority,
        initialStatus,
        input.campaignId ?? null,
        input.channelSessionId ?? null,
        agentId,
        input.contactId ?? null,
        input.conversationId ?? null,
        input.siteUrl ?? null,
        legalBasis.id,
        idempotencyKey,
        input.nextSendAt ? input.nextSendAt.toISOString() : null,
        input.indicacao ? JSON.stringify(input.indicacao) : null,
        null, // texto_fixo legado nunca vira corpo enviável
        input.followupEnrollmentId ?? null,
        input.followupNodeId ?? null,
      ],
    );

    const inserted = itemRes.rows[0];
    if (!inserted) {
      await client.query("COMMIT");
      return {
        created: false,
        queueItemId: null,
        legalBasisId: legalBasis.id,
        reason: "duplicate_idempotency_key",
      };
    }

    await client.query(
      `INSERT INTO public.prospecting_queue_events (organization_id, queue_item_id, event_type, request_id, payload)
       VALUES ($1, $2, 'legal_basis_registered', $3, $4::jsonb),
              ($1, $2, $5, $3, $6::jsonb)`,
      [
        input.organizationId,
        inserted.id,
        input.requestId,
        JSON.stringify({ origin: input.origin, reference: input.reference }),
        initialStatus === "blocked_lgpd" ? "blocked_lgpd" : "created",
        JSON.stringify({
          priority,
          origin: input.origin,
          finalidade,
          agent_id: agentId,
          ...(varianteSdr
            ? { experimento_sdr: "sdr_ab_saturacao_20261222", variante: varianteSdr }
            : {}),
        }),
      ],
    );

    await client.query("COMMIT");
    logger.info("[fila-b2b] item enfileirado", {
      request_id: input.requestId,
      queue_item_id: inserted.id,
      tenant_id: input.tenantId,
      organization_id: input.organizationId,
      origin: input.origin,
      etapa: "ingestao",
      duracao_ms: Date.now() - startedAt,
      status: initialStatus,
    });
    return { created: true, queueItemId: inserted.id, legalBasisId: legalBasis.id };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Recupera itens que ficaram presos em 'reserved' por mais de timeoutMinutes (padrão 10m):
 * - Itens com menos de 3 tentativas voltam para 'pending';
 * - Itens com 3 ou mais tentativas viram 'failed'.
 */
export async function recuperarItensPresosEmReserved(
  pool: pg.Pool,
  organizationId: string,
  timeoutMinutes = 10,
): Promise<number> {
  const res = await pool.query<{
    id: string;
    organization_id: string;
    status: string;
    followup_enrollment_id: string | null;
    followup_node_id: string | null;
  }>(
    `UPDATE public.prospecting_queue_items
     SET status = CASE WHEN attempts >= 3 THEN 'failed' ELSE 'pending' END,
         updated_at = now()
     WHERE organization_id = $1
       AND status = 'reserved'
       AND reserved_at < now() - ($2 || ' minutes')::interval
     RETURNING id, organization_id, status, followup_enrollment_id, followup_node_id`,
    [organizationId, String(timeoutMinutes)],
  );
  // Item do fluxo que morreu preso: a inscrição não pode ficar em recheck até
  // o dead-man. Falha definitiva = skipped (cancela a cadência, decisão
  // consciente documentada na PR 4).
  for (const row of res.rows ?? []) {
    if (row.status === "failed" && row.followup_enrollment_id && row.followup_node_id) {
      await retornarAoFluxo(
        pool,
        row,
        { kind: "skipped", reason: "item_preso_reserved" },
        "recuperacao-reserved",
      );
    }
  }
  const count = res.rowCount ?? 0;
  if (count > 0) {
    logger.warn("[fila-b2b] itens presos em reserved recuperados", {
      organization_id: organizationId,
      recuperados: count,
      timeout_minutes: timeoutMinutes,
    });
  }
  return count;
}

/**
 * Obtém ou inicializa o lote ativo de cadência anti-ban na tabela prospecting_send_batches.
 *
 * A PAUSA ENTRE LOTES VALE AQUI (rewire — bug Energy Field/H2O): antes, só
 * o lote `active` era lido — quando um lote fechava (`completed`, com
 * `pause_until` no futuro), o próximo tick não o enxergava, criava outro
 * lote na hora e o envio seguinte saía 59 s depois do anterior, sem pausa.
 * Agora o lote `completed` com pausa no futuro volta como `paused`, e o tick
 * o respeita (devolve o item para pending com `next_send_at` = fim da pausa).
 */
export async function obterOuCriarLoteAtivo(
  client: pg.PoolClient,
  organizationId: string,
  channelSessionId: string,
): Promise<SendBatchState> {
  const res = await client.query<{
    id: string;
    batch_number: number;
    messages_in_batch: number;
    target_batch_size: number;
    pause_until: Date | null;
    next_send_at: Date | null;
    status: string;
  }>(
    `SELECT id, batch_number, messages_in_batch, target_batch_size, pause_until, next_send_at, status
     FROM public.prospecting_send_batches
     WHERE organization_id = $1 AND channel_session_id = $2 AND status = 'active'
     ORDER BY created_at DESC
     LIMIT 1
     FOR UPDATE`,
    [organizationId, channelSessionId],
  );

  if (res.rows[0]) {
    const r = res.rows[0];
    return {
      id: r.id,
      batchNumber: r.batch_number,
      messagesInBatch: r.messages_in_batch,
      targetBatchSize: r.target_batch_size,
      pauseUntil: r.pause_until ? new Date(r.pause_until) : null,
      nextSendAt: r.next_send_at ? new Date(r.next_send_at) : null,
      status: r.status as "active",
    };
  }

  // Sem lote ativo: o último lote fechado ainda pode estar em pausa — a
  // pausa é do CANAL, não do lote que acabou. Sem esta leitura, a pausa de
  // 10–15 min entre lotes nunca era aplicada.
  const pausadoRes = await client.query<{
    id: string;
    batch_number: number;
    messages_in_batch: number;
    target_batch_size: number;
    pause_until: Date | null;
    next_send_at: Date | null;
  }>(
    `SELECT id, batch_number, messages_in_batch, target_batch_size, pause_until, next_send_at
     FROM public.prospecting_send_batches
     WHERE organization_id = $1 AND channel_session_id = $2 AND status = 'completed'
       AND pause_until IS NOT NULL AND pause_until > now()
     ORDER BY created_at DESC
     LIMIT 1
     FOR UPDATE`,
    [organizationId, channelSessionId],
  );

  if (pausadoRes.rows[0]) {
    const r = pausadoRes.rows[0];
    return {
      id: r.id,
      batchNumber: r.batch_number,
      messagesInBatch: r.messages_in_batch,
      targetBatchSize: r.target_batch_size,
      pauseUntil: r.pause_until ? new Date(r.pause_until) : null,
      nextSendAt: r.next_send_at ? new Date(r.next_send_at) : null,
      status: "paused",
    };
  }

  const lastBatchRes = await client.query<{ batch_number: number }>(
    `SELECT batch_number
     FROM public.prospecting_send_batches
     WHERE organization_id = $1 AND channel_session_id = $2
     ORDER BY batch_number DESC
     LIMIT 1`,
    [organizationId, channelSessionId],
  );
  const nextBatchNum = (lastBatchRes.rows[0]?.batch_number ?? 0) + 1;
  const targetSize = sortearTamanhoLote(nextBatchNum);

  const insertRes = await client.query<{ id: string }>(
    `INSERT INTO public.prospecting_send_batches (
       organization_id, channel_session_id, status, batch_number,
       messages_in_batch, target_batch_size
     ) VALUES ($1, $2, 'active', $3, 0, $4)
     RETURNING id`,
    [organizationId, channelSessionId, nextBatchNum, targetSize],
  );

  return {
    id: insertRes.rows[0]!.id,
    batchNumber: nextBatchNum,
    messagesInBatch: 0,
    targetBatchSize: targetSize,
    pauseUntil: null,
    nextSendAt: null,
    status: "active",
  };
}

/**
 * Avança o contador do lote e programa o próximo envio/pausa com minutos e segundos variáveis.
 */
export async function avancarCadenciaAposEnvio(
  client: pg.PoolClient,
  organizationId: string,
  channelSessionId: string,
  batch: SendBatchState,
  agora: Date = new Date(),
  knobs?: KnobsDaFila,
): Promise<{ proximoEnvio: Date; loteFechado: boolean }> {
  const janela = knobs ? knobsDaFilaParaJanela(knobs) : undefined;
  const novasMensagens = batch.messagesInBatch + 1;
  if (novasMensagens >= batch.targetBatchSize) {
    // Lote concluído: pausa de 10 a 15 min (600 a 900s) com variação humana anti-padrão
    const pausaSegundos = sortearPausaLoteSegundos();
    let dataPausa = calcularProximoEnvioNaJanela(agora, pausaSegundos, janela);
    dataPausa = garantirMinutoESegundoDiferentes(dataPausa, agora);

    await client.query(
      `UPDATE public.prospecting_send_batches
       SET status = 'completed',
           messages_in_batch = $3,
           pause_until = $4,
           updated_at = now()
       WHERE id = $1 AND organization_id = $2`,
      [batch.id, organizationId, novasMensagens, dataPausa.toISOString()],
    );
    return { proximoEnvio: dataPausa, loteFechado: true };
  } else {
    // Dentro do lote: intervalo entre mensagens — dos knobs do canal
    // (throttle + jitter) quando há, senão 180–240s como sempre.
    const intervaloSegundos = knobs
      ? sortearIntervaloComKnobs(knobs.throttleSeconds, knobs.jitterSeconds)
      : sortearIntervaloMensagemSegundos();
    let dataProximo = calcularProximoEnvioNaJanela(agora, intervaloSegundos, janela);
    dataProximo = garantirMinutoESegundoDiferentes(dataProximo, agora);

    await client.query(
      `UPDATE public.prospecting_send_batches
       SET messages_in_batch = $3,
           next_send_at = $4,
           updated_at = now()
       WHERE id = $1 AND organization_id = $2`,
      [batch.id, organizationId, novasMensagens, dataProximo.toISOString()],
    );
    return { proximoEnvio: dataProximo, loteFechado: false };
  }
}

/**
 * TETO ÚNICO DE ABORDAGENS NOVAS POR TELEFONE/DIA (dono, 28/dez/2026).
 *
 * A conta é uma só (`limiteDiarioEfetivoDaFila`): teto do dono no
 * `daily_limit` (1–15, padrão 15) × faixa de pareamento do número
 * (0–24h 2–3, 24–48h 5–6, 48–72h 8–10, 72h+ 11–15 variando por
 * telefone+dia). Sem escala de aquecimento por cima, sem reescrita
 * diária do vigia, sem teto do canal nesta conta. A contagem é POR
 * TELEFONE (sessões do mesmo número somam), só `abordagem_inicial`
 * de hoje (America/Sao_Paulo) — follow-up não consome nem espera
 * este teto (quem chama só consulta para abordagem nova).
 *
 * Idade do pareamento: `channel_knobs.number_activated_at` (o vigia
 * grava ao observar reconexão/troca de número); sem ela, a criação
 * da sessão; sem sessão, faixa estável cortada no teto do dono.
 */
export async function tetoDiarioAtingido(
  pool: pg.Pool,
  organizationId: string,
  campaignId: string,
): Promise<{ atingido: boolean; limite: number; enviados: number }> {
  const limiteRes = await pool.query<{
    daily_limit: string | null;
    channel_session_id: string | null;
    phone_number: string | null;
    pareado_em: string | null;
  }>(
    `SELECT pc.config->>'daily_limit' AS daily_limit,
            pc.channel_session_id,
            cs.phone_number,
            coalesce(k.number_activated_at, cs.created_at)::text AS pareado_em
       FROM public.prospecting_campaigns pc
       LEFT JOIN public.channel_sessions cs
         ON cs.id = pc.channel_session_id AND cs.organization_id = pc.organization_id
        AND cs.archived_at IS NULL
       LEFT JOIN public.channel_knobs k
         ON k.channel_session_id = pc.channel_session_id
        AND k.organization_id = pc.organization_id
      WHERE pc.organization_id = $1 AND pc.id = $2`,
    [organizationId, campaignId],
  );
  const bruto = Number(limiteRes.rows[0]?.daily_limit ?? 15);
  const dailyLimitCampanha = Number.isFinite(bruto) && bruto > 0 ? Math.floor(bruto) : 15;
  const sessaoId = limiteRes.rows[0]?.channel_session_id ?? null;
  const telefone = limiteRes.rows[0]?.phone_number ?? null;
  const pareadoEm = limiteRes.rows[0]?.pareado_em ? new Date(limiteRes.rows[0].pareado_em) : null;
  const idadePareamentoHoras =
    pareadoEm && Number.isFinite(pareadoEm.getTime())
      ? Math.max(0, (Date.now() - pareadoEm.getTime()) / 3_600_000)
      : null;
  const limite = limiteDiarioEfetivoDaFila({
    dailyLimitCampanha,
    idadePareamentoHoras,
    chaveNumero: telefone ?? sessaoId ?? campaignId,
    dataISO: new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date()),
  });
  const enviadosRes = telefone
    ? await pool.query<{ total: string }>(
        `SELECT count(*)::text AS total
           FROM public.prospecting_queue_items q
           JOIN public.channel_sessions cs ON cs.id = q.channel_session_id
          WHERE cs.phone_number = $1 AND q.status = 'sent'
            AND q.finalidade = 'abordagem_inicial'
            AND q.sent_at >= ((now() AT TIME ZONE 'America/Sao_Paulo')::date)::timestamp
                            AT TIME ZONE 'America/Sao_Paulo'`,
        [telefone],
      )
    : await pool.query<{ total: string }>(
        `SELECT count(*)::text AS total
           FROM public.prospecting_queue_items
          WHERE organization_id = $1 AND campaign_id = $2 AND status = 'sent'
            AND finalidade = 'abordagem_inicial'
            AND sent_at >= ((now() AT TIME ZONE 'America/Sao_Paulo')::date)::timestamp
                            AT TIME ZONE 'America/Sao_Paulo'`,
        [organizationId, campaignId],
      );
  const enviados = Number(enviadosRes.rows[0]?.total ?? 0);
  return { atingido: enviados >= limite, limite, enviados };
}

/**
 * Agenda o follow-up da abordagem: `followup_days` depois do envio (knob da
 * campanha, default 2), se não responder, dentro da janela de envio do canal.
 *
 * É um SEGUNDO item da fila para o mesmo lead/campanha — mesma origem, mesmo
 * agente, mesma conversa — com `finalidade='followup'` e `next_send_at` no
 * dia do follow-up. A chave de idempotência muda com a finalidade, então não
 * colide com a abordagem; o dedupe por (org, lead, campanha) barra um segundo
 * agendamento enquanto o primeiro estiver pending/reserved. Se o lead
 * responder, a validação do follow-up cancela o item (nunca o envia).
 */
export async function agendarFollowUpFilaB2B(
  pool: pg.Pool,
  item: ReservedQueueItem,
  requestId: string,
  agora: Date = new Date(),
): Promise<EnqueueFilaB2BResult> {
  // DEDUP ESTENDIDO (fila única, item 3): o fluxo já está acompanhando este
  // contato — um follow-up da fila seria o SEGUNDO follow-up sobre ele, com
  // texto e ritmo diferentes. Não lança: o chamador já trata `created:false`
  // como `ignorados` (varredura) ou warn (passo 7 do tick).
  if (item.contact_id) {
    const emAndamento = await pool.query<{ um: number }>(
      `SELECT 1 AS um FROM public.followup_enrollments
        WHERE organization_id = $1 AND contact_id = $2
          AND status IN ('active', 'waiting_reply', 'paused_handoff')
        LIMIT 1`,
      [item.organization_id, item.contact_id],
    );
    if (emAndamento.rows.length > 0) {
      logger.warn("[fila-b2b] follow-up não agendado: contato com enrollment vivo no fluxo", {
        organization_id: item.organization_id,
        queue_item_id: item.id,
        lead_id: item.lead_id,
        contact_id: item.contact_id,
        request_id: requestId,
      });
      return {
        created: false,
        queueItemId: null,
        legalBasisId: null,
        reason: "followup_em_andamento_no_fluxo",
      };
    }
  }
  const [dias, knobs] = await Promise.all([
    lerFollowUpDiasDaCampanha(pool, item.organization_id, item.campaign_id),
    carregarKnobsDaFilaParaTick(pool, item.organization_id, item.channel_session_id),
  ]);
  return enfileirarItemFilaB2B(pool, {
    organizationId: item.organization_id,
    tenantId: item.tenant_id,
    leadId: item.lead_id,
    origin: item.origin,
    // A MESMA referência da abordagem: a base legal é uma só por (tenant,
    // lead, origem), e o upsert dela sobrescreveria a referência original se
    // o follow-up trouxesse outra.
    reference: item.reference ?? `followup:${item.id}`,
    requestId,
    campaignId: item.campaign_id,
    channelSessionId: item.channel_session_id,
    agentId: item.agent_id,
    contactId: item.contact_id,
    conversationId: item.conversation_id,
    siteUrl: item.site_url,
    finalidade: "followup",
    nextSendAt: calcularFollowUpNaJanela(agora, knobsDaFilaParaJanela(knobs), dias),
  });
}

export interface VarreduraFollowUpsVencidosResultado {
  /** Abordagens vencidas encontradas (com conversa elegível para follow-up). */
  verificados: number;
  /** Follow-ups enfileirados de verdade (item novo na fila). */
  agendados: number;
  /** Já tinham follow-up (o dedupe do enqueue barrou) — nada a fazer. */
  ignorados: number;
  /** Falhas ao enfileirar um lead (a varredura seguiu para o próximo). */
  erros: number;
}

/**
 * Varredura de follow-ups vencidos da Fila B2B (decisão do usuário, 04/dez/2026):
 * o follow-up passa a ir PELA FILA, no ritmo dela, para TODOS os tenants.
 *
 * Por que ela existe: o follow-up só era agendado no passo 7 do
 * `processarItemFilaB2BNoTick`, logo depois de uma abordagem ENVIADA PELA
 * FILA. A abordagem que saiu POR FORA da fila — envio direto pelo canal (os 22
 * follow-ups de 04/dez, que ainda calaram o agente por 60 min cada um),
 * turno ao vivo, ou antes do rewire — nunca ganhou item de follow-up, e sem
 * varredura ela morria sem próximo passo: ninguém re-agendava, ninguém via.
 *
 * O que ela faz, por organização (então a regra vale para todo tenant com
 * fila, sem tocar em provisionamento): procura abordagens enviadas há
 * `DIAS_ENTRE_ABORDAGEM_E_FOLLOWUP` dias ou mais, sem resposta do lead e
 * SEM nenhum item de follow-up para o mesmo lead/campanha, e enfileira o
 * follow-up chamando `agendarFollowUpFilaB2B` — o mesmo caminho do passo 7,
 * com as mesmas proteções (dedupe por lead+campaign, chave de idempotência
 * com a finalidade, mesma base legal, texto escrito pelo agente na hora do
 * envio, nunca texto fixo).
 *
 * A elegibilidade da conversa é a MESMA da validação do follow-up no tick
 * (`validarEnvioItemFilaB2B`): tem que ter a nossa abordagem
 * (`last_outbound_at`), NÃO ter resposta (`last_inbound_at`), não estar
 * silenciada, fechada nem com humano. O resto — campanha ligada, veto do
 * contato, base legal, janela, teto diário — o tick re-valida na hora do
 * envio; a varredura só não enfileira o que já nasceu inútil. Um lead com
 * problema ao enfileirar não para a varredura: ele é contado em `erros` e
 * a próxima rodada tenta de novo.
 *
 * Idempotência: a varredura só lista abordagens SEM follow-up, e o enqueue
 * barra o segundo item ativo para o mesmo lead+campaign — rodar duas vezes
 * (dois ticks, dois workers) não duplica nada.
 */
export async function varrerFollowUpsVencidosFilaB2B(
  pool: pg.Pool,
  organizationId: string,
  requestId: string,
  opcoes?: { limite?: number },
): Promise<VarreduraFollowUpsVencidosResultado> {
  const limite = Math.max(1, Math.min(opcoes?.limite ?? 20, 100));
  const resultado: VarreduraFollowUpsVencidosResultado = {
    verificados: 0,
    agendados: 0,
    ignorados: 0,
    erros: 0,
  };

  const { rows } = await pool.query<ReservedQueueItem & { sent_at: string }>(
    `SELECT q.id, q.organization_id, q.tenant_id, q.lead_id, q.origin,
            q.finalidade, q.priority, q.status, q.campaign_id,
            q.channel_session_id, q.agent_id, q.contact_id,
            q.conversation_id, q.site_url, q.external_id, q.attempts,
            q.sent_at, b.reference AS reference
       FROM public.prospecting_queue_items q
       JOIN public.prospecting_legal_bases b ON b.id = q.legal_basis_id
       JOIN public.conversations c
         ON c.id = q.conversation_id AND c.organization_id = q.organization_id
      WHERE q.organization_id = $1
        AND q.finalidade = 'abordagem_inicial'
        AND q.status = 'sent'
        AND q.sent_at <= now() - interval '1 day' * $2
        AND NOT EXISTS (
          SELECT 1 FROM public.prospecting_queue_items f
           WHERE f.organization_id = q.organization_id
             AND f.lead_id = q.lead_id
             AND f.campaign_id IS NOT DISTINCT FROM q.campaign_id
             AND f.finalidade = 'followup'
        )
        AND c.last_outbound_at IS NOT NULL
        AND c.last_inbound_at IS NULL
        AND c.assigned_to_user_id IS NULL
        AND c.status NOT IN ('closed', 'resolved', 'archived', 'claimed')
        AND (c.bot_silenced_until IS NULL OR c.bot_silenced_until < now())
      ORDER BY q.sent_at ASC
      LIMIT $3`,
    [organizationId, DIAS_ENTRE_ABORDAGEM_E_FOLLOWUP, limite],
  );

  resultado.verificados = rows.length;
  for (const abordagem of rows) {
    try {
      // O follow-up vence na data da ABORDAGEM + 2 dias (não "agora + 2
      // dias"): a abordagem já saiu há 2+ dias, então o item nasce elegível
      // na hora — ou na próxima abertura da janela, se a data cair fora dela.
      const res = await agendarFollowUpFilaB2B(
        pool,
        abordagem,
        requestId,
        new Date(abordagem.sent_at),
      );
      if (res.created) {
        resultado.agendados += 1;
      } else {
        resultado.ignorados += 1;
      }
    } catch (err) {
      resultado.erros += 1;
      logger.warn("[fila-b2b] varredura de follow-up: lead pulado por falha ao enfileirar", {
        organization_id: organizationId,
        queue_item_id: abordagem.id,
        lead_id: abordagem.lead_id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (resultado.verificados > 0) {
    logger.info("[fila-b2b] varredura de follow-ups vencidos", {
      organization_id: organizationId,
      ...resultado,
    });
  }
  return resultado;
}

/**
 * Reserva atomicamente o próximo item elegível (prioridade DESC, created_at ASC)
 * usando FOR UPDATE SKIP LOCKED e garantindo base legal ativa (revoked_at IS NULL),
 * ausência de external_id já aceito pelo canal de mensageria e respeito a next_send_at.
 */
export async function reservarProximoItemFilaB2B(
  pool: pg.Pool,
  organizationId: string,
  requestId: string,
): Promise<ReservedQueueItem | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const res = await client.query<ReservedQueueItem>(
      `WITH candidate AS (
         SELECT q.id, b.reference AS reference
         FROM public.prospecting_queue_items q
         JOIN public.prospecting_legal_bases b ON b.id = q.legal_basis_id
         -- GUARDA DE SESSÃO (03/dez/2026): a reserva só acontece com a
         -- campanha RODANDO e a sessão WORKING. Sem ela, o primeiro tick com
         -- o WhatsApp caído PAUSAVA a campanha e QUEIMAVA 1 item como failed
         -- no mesmo tick — a validação exigia a campanha running e o catch
         -- marcava o item como falho por um motivo que não era dele. LEFT
         -- JOIN de propósito: item sem campanha/sessão (dado incompleto)
         -- continua reservando e falha como dados_de_envio_incompletos,
         -- como antes — a guarda só barra o que EXISTE e está fora do ar.
         LEFT JOIN public.prospecting_campaigns c
           ON c.id = q.campaign_id AND c.organization_id = q.organization_id
         LEFT JOIN public.channel_sessions s
           ON s.id = q.channel_session_id AND s.organization_id = q.organization_id
         LEFT JOIN public.contacts ct
           ON ct.id = q.contact_id AND ct.organization_id = q.organization_id
         WHERE q.organization_id = $1
           -- FILA SÓ DE WHATSAPP CONFIRMADO (dono, 01/jan/2027): sem
           -- telefone nunca reserva; abordagem inicial (fora do
           -- tenant 2 preservado) só reserva com phone_whatsapp='sim'.
           -- Não confirmado fica pending sem travar os próximos: a
           -- varredura confirma/descarta e a fila avança sozinha.
           AND ct.id IS NOT NULL
           AND coalesce(regexp_replace(ct.phone_number, '\\D', '', 'g'), '') <> ''
           AND (q.finalidade = 'followup' OR q.tenant_id = 2
                OR ct.phone_whatsapp = 'sim')
           AND q.status = 'pending'
           AND q.external_id IS NULL
           AND b.revoked_at IS NULL
           AND (q.next_send_at IS NULL OR q.next_send_at <= now())
           AND (c.id IS NULL OR (c.status = 'running'
                AND coalesce(c.config->>'arquivada_em', '') = ''))
           -- CANAL ARQUIVADO NUNCA PASSA (28/dez): o JOIN antigo filtrava
           -- archived_at e a sessão arquivada caía no "s.id IS NULL" —
           -- passava como se não existisse. Agora arquivada barra, e
           -- número compartilhado com outra organização também (só
           -- sessão VIVA da outra conta conta; morta antiga não barra).
           AND (q.channel_session_id IS NULL
                OR (s.id IS NOT NULL AND s.archived_at IS NULL
                    AND s.status = 'WORKING'
                    AND NOT EXISTS (
                      SELECT 1 FROM public.channel_sessions outra
                       WHERE outra.phone_number IS NOT NULL
                         AND outra.phone_number = s.phone_number
                         AND outra.organization_id <> q.organization_id
                         AND outra.archived_at IS NULL
                         AND outra.status IN ('WORKING', 'STARTING', 'SCAN_QR_CODE')
                    )))
           -- NUNCA OS DOIS NO MESMO DIA (fila única, item 3): se o contato
           -- já recebeu o OUTRO tipo hoje (abordagem ou follow-up), o item
           -- fica para amanhã — sem reservar à toa (não queima attempts).
           -- O corte de dia é o mesmo de tetoDiarioAtingido
           -- (America/Sao_Paulo). Contato NULL nunca casa (= com NULL).
           AND NOT EXISTS (
             SELECT 1 FROM public.prospecting_queue_items outro
              WHERE outro.organization_id = q.organization_id
                AND outro.contact_id = q.contact_id
                AND outro.id <> q.id
                AND outro.status = 'sent'
                AND outro.finalidade <> q.finalidade
                AND outro.sent_at >= ((now() AT TIME ZONE 'America/Sao_Paulo')::date)::timestamp
                                     AT TIME ZONE 'America/Sao_Paulo'
           )
         -- PRIORIDADE É DOS NOVOS (dono, 14/dez/2026): abordagem inicial
         -- sai ANTES do follow-up. O bônus +100 do follow-up (item 3 da fila
         -- única) fazia o follow-up comer o teto diário inteiro e a
         -- abordagem de site novo morrer de fome — medido: dia só de
         -- follow-up com dezenas de abordagens vencidas esperando. Dentro
         -- de cada finalidade, prioridade e antiguidade mandam como antes.
         ORDER BY (q.finalidade = 'followup') ASC, q.priority DESC, q.created_at ASC
         FOR UPDATE OF q SKIP LOCKED
         LIMIT 1
       )
       UPDATE public.prospecting_queue_items q
       SET status = 'reserved',
           reserved_at = now(),
           attempts = q.attempts + 1,
           updated_at = now()
       FROM candidate c
       WHERE q.id = c.id
       RETURNING q.id, q.organization_id, q.tenant_id, q.lead_id, q.origin, q.finalidade, q.priority,
                 q.campaign_id, q.channel_session_id, q.agent_id, q.contact_id,
                 q.conversation_id, q.site_url, q.external_id, c.reference, q.attempts, q.indicacao,
                 q.texto_fixo, q.followup_enrollment_id, q.followup_node_id, q.created_at`,
      [organizationId],
    );
    const item = res.rows[0] ?? null;
    if (item) {
      await client.query(
        `INSERT INTO public.prospecting_queue_events (organization_id, queue_item_id, event_type, request_id, payload)
         VALUES ($1, $2, 'reserved', $3, $4::jsonb)`,
        [organizationId, item.id, requestId, JSON.stringify({ attempts: item.attempts })],
      );
    }
    await client.query("COMMIT");
    return item;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function registrarEnvioAceitoFilaB2B(
  pool: pg.Pool,
  organizationId: string,
  queueItemId: string,
  externalId: string,
  requestId: string,
): Promise<void> {
  await pool.query(
    `UPDATE public.prospecting_queue_items
     SET status = 'sent',
         external_id = $3,
         sent_at = now(),
         updated_at = now()
     WHERE id = $1 AND organization_id = $2`,
    [queueItemId, organizationId, externalId],
  );
  await pool.query(
    `INSERT INTO public.prospecting_queue_events (organization_id, queue_item_id, event_type, request_id, payload)
     VALUES ($1, $2, 'sent', $3, $4::jsonb)`,
    [organizationId, queueItemId, requestId, JSON.stringify({ external_id: externalId })],
  );
}

export async function revogarBaseLegalPorOptOut(
  pool: pg.Pool,
  tenantId: number,
  leadId: string,
  reason: string,
  requestId: string,
): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const bases = await client.query<{ id: string; organization_id: string }>(
      `UPDATE public.prospecting_legal_bases
       SET revoked_at = now(),
           revocation_reason = $3
       WHERE tenant_id = $1 AND lead_id = $2 AND revoked_at IS NULL
       RETURNING id, organization_id`,
      [tenantId, leadId, reason],
    );
    if (bases.rowCount === 0) {
      await client.query("COMMIT");
      return 0;
    }
    const items = await client.query<{ id: string; organization_id: string }>(
      `UPDATE public.prospecting_queue_items
       SET status = 'optout',
           updated_at = now()
       WHERE tenant_id = $1 AND lead_id = $2 AND status IN ('pending', 'reserved', 'failed')
       RETURNING id, organization_id, followup_enrollment_id, followup_node_id`,
      [tenantId, leadId],
    );
    for (const item of items.rows) {
      await client.query(
        `INSERT INTO public.prospecting_queue_events (organization_id, queue_item_id, event_type, request_id, payload)
         VALUES ($1, $2, 'optout', $3, $4::jsonb),
                ($1, $2, 'revoked', $3, $4::jsonb)`,
        [item.organization_id, item.id, requestId, JSON.stringify({ reason })],
      );
    }
    await client.query("COMMIT");
    for (const item of items.rows as Array<{
      id: string;
      organization_id: string;
      followup_enrollment_id: string | null;
      followup_node_id: string | null;
    }>) {
      if (item.followup_enrollment_id && item.followup_node_id) {
        await retornarAoFluxo(
          pool,
          item,
          { kind: "skipped", reason: `optout: ${reason}` },
          requestId,
        );
      }
    }
    return items.rowCount ?? 0;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * VARREDURA GLOBAL DE LEAD ANTIGO (dono, 31/dez/2026): fila só de lead
 * novo, em TODOS os tenants. Item de abordagem inicial `pending` há
 * mais que a validade, sem envio, sai como perdido antigo: cancela
 * guardado (só `pending` sem external_id — item reservado é barrado na
 * validação do envio), grava motivo e evento, e rotaciona a
 * idempotency_key para um site regenerado do mesmo lead poder renascer
 * na fila. Não envia nada, não revoga base legal (não é opt-out) e não
 * depende de campanha rodando, janela ou sessão: roda no tick global
 * antes da seleção de organizações, em lote limitado.
 * A lista clássica (`prospecting_candidates` new/queued antiga) segue
 * a mesma validade: vira `skipped` com o mesmo motivo.
 */
export async function varrerItensAntigosFilaB2B(
  pool: pg.Pool,
  requestId: string,
  limite = 200,
): Promise<{ cancelados: number; candidatosDescartados: number }> {
  const corte = `now() - interval '${VALIDADE_ABORDAGEM_DIAS} days'`;
  const cancelados = await pool.query<{ id: string; organization_id: string }>(
    `WITH antigos AS (
       SELECT id FROM public.prospecting_queue_items
        WHERE status = 'pending'
          AND finalidade = 'abordagem_inicial'
          AND external_id IS NULL
          AND created_at < ${corte}
        ORDER BY created_at ASC
        LIMIT $1
        FOR UPDATE SKIP LOCKED
     )
     UPDATE public.prospecting_queue_items q
        SET status = 'cancelled',
            last_error = $2,
            idempotency_key = q.idempotency_key || ':cancelado:' || q.id::text,
            updated_at = now()
       FROM antigos a
      WHERE q.id = a.id AND q.status = 'pending'
      RETURNING q.id, q.organization_id`,
    [limite, MOTIVO_LEAD_ANTIGO],
  );
  for (const row of cancelados.rows) {
    await pool.query(
      `INSERT INTO public.prospecting_queue_events
         (organization_id, queue_item_id, event_type, request_id, payload)
       VALUES ($1, $2, 'cancelled', $3, $4::jsonb)`,
      [row.organization_id, row.id, requestId,
       JSON.stringify({ motivo: MOTIVO_LEAD_ANTIGO })],
    );
  }
  const candidatos = await pool.query(
    `UPDATE public.prospecting_candidates
        SET status = 'skipped', error = $1, updated_at = now()
      WHERE status IN ('new', 'queued') AND created_at < ${corte}`,
    [MOTIVO_LEAD_ANTIGO],
  );
  return {
    cancelados: cancelados.rowCount ?? 0,
    candidatosDescartados: candidatos.rowCount ?? 0,
  };
}

/**
 * VARREDURA GLOBAL DE WHATSAPP CONFIRMADO (dono, 01/jan/2027): fila
 * só de elegível confirmado, em TODOS os tenants (tenant 2
 * preservado). Item de abordagem inicial `pending` sem telefone ou
 * com `phone_whatsapp='nao'` sai como perdido definitivo: cancela
 * guardado, grava motivo/evento, rotaciona a idempotency_key e avisa
 * a FraLib pela ponte (`lost`/`descartado`). Não confirmado
 * (`nao_sei`) é checado ao vivo pela sessão do item: confirmou grava
 * `sim` e vira elegível; sem WhatsApp descarta igual; inconclusivo
 * adia 1h sem travar os próximos (a reserva só pega `sim`). Roda no
 * tick global, em lote limitado, sem depender de campanha/janela.
 */
export async function varrerItensSemWhatsappConfirmadoFilaB2B(
  pool: pg.Pool,
  requestId: string,
  limite = 20,
): Promise<{ descartados: number; confirmados: number; inconclusivos: number }> {
  const candidatos = await pool.query<{
    id: string;
    organization_id: string;
    tenant_id: number;
    lead_id: string;
    contact_id: string | null;
    channel_session_id: string | null;
    phone_number: string | null;
    phone_whatsapp: string | null;
  }>(
    `SELECT q.id, q.organization_id, q.tenant_id, q.lead_id, q.contact_id,
            q.channel_session_id, ct.phone_number, ct.phone_whatsapp
       FROM public.prospecting_queue_items q
       LEFT JOIN public.contacts ct
         ON ct.id = q.contact_id AND ct.organization_id = q.organization_id
      WHERE q.status = 'pending'
        AND q.finalidade = 'abordagem_inicial'
        AND q.external_id IS NULL
        AND q.tenant_id <> 2
        AND (q.next_send_at IS NULL OR q.next_send_at <= now())
        AND (ct.id IS NULL
             OR coalesce(regexp_replace(ct.phone_number, '\\D', '', 'g'), '') = ''
             OR ct.phone_whatsapp IS DISTINCT FROM 'sim')
      ORDER BY q.created_at ASC
      LIMIT $1
      FOR UPDATE OF q SKIP LOCKED`,
    [limite],
  );
  let descartados = 0;
  let confirmados = 0;
  let inconclusivos = 0;

  const descartar = async (
    item: (typeof candidatos.rows)[number],
    motivo: string,
    tipoPonte: "numero_sem_telefone" | "numero_sem_whatsapp",
  ) => {
    const cancelado = await pool.query(
      `UPDATE public.prospecting_queue_items q
          SET status = 'cancelled',
              last_error = $2,
              idempotency_key = q.idempotency_key || ':cancelado:' || q.id::text,
              updated_at = now()
        WHERE q.id = $1 AND q.status = 'pending'`,
      [item.id, motivo],
    );
    if ((cancelado.rowCount ?? 0) === 0) return;
    descartados += 1;
    await pool.query(
      `INSERT INTO public.prospecting_queue_events
         (organization_id, queue_item_id, event_type, request_id, payload)
       VALUES ($1, $2, 'cancelled', $3, $4::jsonb)`,
      [item.organization_id, item.id, requestId, JSON.stringify({ motivo })],
    );
    void notificarEventoDaPonte(
      pool,
      item.organization_id,
      { crmLeadId: item.lead_id, contactId: item.contact_id, queueItemId: item.id },
      { tipo: tipoPonte },
    ).catch(() => {});
  };

  for (const item of candidatos.rows) {
    const elegibilidade = elegibilidadeWhatsappFila({
      tenantId: item.tenant_id,
      finalidade: "abordagem_inicial",
      telefone: item.phone_number,
      phoneWhatsapp: item.phone_whatsapp,
    });
    if (elegibilidade === "sem_telefone") {
      await descartar(item, MOTIVO_SEM_TELEFONE, "numero_sem_telefone");
      continue;
    }
    if (elegibilidade === "sem_whatsapp") {
      await descartar(item, MOTIVO_SEM_WHATSAPP, "numero_sem_whatsapp");
      continue;
    }
    if (elegibilidade === "elegivel" || !item.contact_id) continue;
    const checagem = await checarWhatsappDoContato(
      pool,
      item.organization_id,
      item.contact_id,
      item.channel_session_id,
    );
    if (checagem.temConta === true) {
      await gravarPhoneWhatsapp(pool, item.organization_id, item.contact_id, "sim");
      confirmados += 1;
    } else if (checagem.temConta === false) {
      await gravarPhoneWhatsapp(pool, item.organization_id, item.contact_id, "nao");
      await descartar(item, MOTIVO_SEM_WHATSAPP, "numero_sem_whatsapp");
    } else {
      inconclusivos += 1;
      await pool.query(
        `UPDATE public.prospecting_queue_items
            SET next_send_at = now() + interval '1 hour',
                last_error = $2,
                updated_at = now()
          WHERE id = $1 AND status = 'pending'`,
        [item.id, MOTIVO_WHATSAPP_NAO_CONFIRMADO],
      );
    }
  }
  return { descartados, confirmados, inconclusivos };
}

export async function marcarStatusFilaB2B(
  pool: pg.Pool,
  organizationId: string,
  queueItemId: string,
  status: "sent" | "failed" | "replied" | "optout" | "cancelled" | "blocked_lgpd",
  requestId: string,
  extraPayload?: Record<string, unknown>,
): Promise<void> {
  await pool.query(
    `UPDATE public.prospecting_queue_items
     SET status = $3,
         updated_at = now()
     WHERE id = $1 AND organization_id = $2`,
    [queueItemId, organizationId, status],
  );
  await pool.query(
    `INSERT INTO public.prospecting_queue_events (organization_id, queue_item_id, event_type, request_id, payload)
     VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [organizationId, queueItemId, status, requestId, JSON.stringify(extraPayload ?? {})],
  );
}

/**
 * Última mensagem enviada na conversa (para o follow-up não repetir a
 * primeira). Falha de leitura vira `null` — o agente escreve sem o texto.
 */
async function lerUltimaMensagemEnviada(
  pool: pg.Pool,
  organizationId: string,
  conversationId: string,
): Promise<string | null> {
  try {
    const res = await pool.query<{ body: string | null }>(
      `SELECT body FROM public.messages
        WHERE organization_id = $1 AND conversation_id = $2 AND direction = 'outbound'
        ORDER BY created_at DESC LIMIT 1`,
      [organizationId, conversationId],
    );
    return res.rows[0]?.body ?? null;
  } catch {
    return null;
  }
}

/**
 * Consome efetivamente o próximo item da Fila B2B dentro da rodada de tickProspecting:
 * 1. Respeita a janela de envio DOS KNOBS DO CANAL (`channel_knobs`: janela,
 *    `prospeccaoDias`, domingo — o admin é o controle da janela; sem linha no
 *    canal valem os defaults 08:00–19:00 seg–sáb);
 * 2. Recupera automaticamente itens presos em 'reserved' (>10min);
 * 3. Valida cadência anti-ban na tabela prospecting_send_batches (pausas entre mensagens e lotes);
 * 4. Reserva atomicamente via FOR UPDATE SKIP LOCKED — só com a campanha
 *    `running` e a sessão `WORKING` (guarda de sessão: sem WhatsApp conectado,
 *    nenhum item é tocado — a campanha pausa antes, e a fila não queima lead);
 * 5. Se houver dados de envio (conversation_id e canal), executa o envio real via sendMessageHandler
 *    com assertServiceBoundarySupabase e assertProspectingDelivery — a mensagem é ESCRITA PELO
 *    AGENTE DA ORIGEM na hora (rewire), nunca texto fixo; respeita o teto diário da campanha;
 * 6. Registra external_id e status 'sent' ou marca status de falha com evento auditável —
 *    falha do canal (`msg.status === 'failed'`) falha o ITEM, não o esconde como `sent`;
 *    `queued`/`sending` devolve o item a `pending` (nada saiu) — só `sent`,
 *    `delivered` e `read` contam como envio aceito. Se a campanha pausar entre
 *    a reserva e o envio, o item também volta a `pending`, sem falhar;
 * 7. Grava o agente da origem como ativo na conversa e agenda o follow-up (2 dias, se não responder).
 */
export async function validarEnvioItemFilaB2B(
  db: ReturnType<typeof createAdminClient>,
  item: ReservedQueueItem,
): Promise<void> {
  // FILA SÓ DE LEAD NOVO (dono, 31/dez/2026): abordagem inicial que
  // esperou mais que a validade não sai atrasada — cancela como
  // perdido antigo (o catch do tick traduz, igual follow-up perdido).
  if (item.finalidade === "abordagem_inicial" && itemAbordagemExpirado(item.created_at)) {
    throw new ProspectingError(MOTIVO_LEAD_ANTIGO, 409, "candidato");
  }
  if (!item.campaign_id || !item.contact_id || !item.conversation_id || !item.channel_session_id) {
    throw new ProspectingError("dados_de_envio_incompletos", 409);
  }

  const [campaign, contact, conversation, organizacao, fonteFila, estadoDoLead] = await Promise.all(
    [
      db
        .from("prospecting_campaigns")
        .select("status")
        .eq("organization_id", item.organization_id)
        .eq("id", item.campaign_id)
        .maybeSingle(),
      db
        .from("contacts")
        .select(`${COLUNAS_DO_CONTATO},phone_number,phone_whatsapp`)
        .eq("organization_id", item.organization_id)
        .eq("id", item.contact_id)
        .maybeSingle(),
      db
        .from("conversations")
        .select("status,last_inbound_at,last_outbound_at,assigned_to_user_id,bot_silenced_until")
        .eq("organization_id", item.organization_id)
        .eq("id", item.conversation_id)
        .eq("contact_id", item.contact_id)
        .maybeSingle(),
      db
        .from("organizations")
        .select("id,status,suspended_at,redacted_at")
        .eq("id", item.organization_id)
        .maybeSingle(),
      // A fonte de fila que aponta para esta campanha — é ela que diz de quem
      // a campanha é (`fila_b2b_campaign_id` → `fila_b2b_tenant_id`).
      db
        .from("webhook_sources")
        .select("fila_b2b_tenant_id")
        .eq("fila_b2b_campaign_id", item.campaign_id)
        .maybeSingle(),
      // A marca de PERDIDO do agente (`lead_state.stage='lost'`): a segunda rede
      // do cancelamento na marcação — cobre o item que nasceu depois dela ou
      // que já estava `reserved` quando ela aconteceu.
      db
        .from("lead_state")
        .select("stage")
        .eq("organization_id", item.organization_id)
        .eq("contact_id", item.contact_id)
        .maybeSingle(),
    ],
  );

  if (
    campaign.error ||
    contact.error ||
    conversation.error ||
    organizacao.error ||
    !campaign.data ||
    campaign.data.status !== "running" ||
    !contact.data ||
    !conversation.data
  ) {
    throw new ProspectingError("campanha_pausada_ou_dados_indisponiveis", 409);
  }

  // FILA SÓ DE WHATSAPP CONFIRMADO (segunda rede, no envio): item
  // reservado antes do gate ou com contato alterado não sai sem
  // telefone/confirmação — cancela como candidato e o próximo avança.
  const elegibilidade = elegibilidadeWhatsappFila({
    tenantId: item.tenant_id,
    finalidade: item.finalidade,
    telefone: (contact.data as { phone_number?: string | null }).phone_number,
    phoneWhatsapp: (contact.data as { phone_whatsapp?: string | null })
      .phone_whatsapp,
  });
  if (elegibilidade === "sem_telefone") {
    throw new ProspectingError(MOTIVO_SEM_TELEFONE, 409, "candidato");
  }
  if (elegibilidade === "sem_whatsapp") {
    throw new ProspectingError(MOTIVO_SEM_WHATSAPP, 409, "candidato");
  }
  if (elegibilidade === "nao_confirmado") {
    throw new ProspectingError(MOTIVO_WHATSAPP_NAO_CONFIRMADO, 409, "candidato");
  }

  if (
    !organizacao.data ||
    !ehOperante(organizacao.data.status) ||
    organizacao.data.suspended_at !== null ||
    organizacao.data.redacted_at !== null
  ) {
    throw new ProspectingError("organizacao_nao_operante", 409);
  }

  // FILTRO DE TENANT (blindagem Passo 4 — segunda rede, no envio): o item
  // só sai se o tenant dele for o tenant da campanha. Se a fonte de fila
  // não existe, não aponta para esta campanha ou não tem tenant de fila,
  // não há vínculo para conferir e o item segue — a trava da porta (Passo 2)
  // já recusou o que não tinha destino certo. Se a leitura da fonte falhar,
  // o filtro também não barra: a segunda rede não pode parar a fila por
  // erro de leitura; o que ela garante é que um item ALHEIO com vínculo
  // conhecido nunca seja enviado.
  //
  // Divergente → o item FALHA com `tenant_divergente` e NUNCA é enviado. O
  // escopo é `candidato`: um item alheio marca o ITEM, não pausa a campanha
  // inteira (o tick só pausa para escopo `campanha`).
  const tenantDaCampanha =
    fonteFila && !fonteFila.error ? (fonteFila.data?.fila_b2b_tenant_id ?? null) : null;
  if (
    tenantDaCampanha !== null &&
    tenantDaCampanha !== undefined &&
    Number(tenantDaCampanha) !== item.tenant_id
  ) {
    throw new ProspectingError("tenant_divergente", 409, "candidato");
  }

  const conv = conversation.data;
  const statusBloqueados = new Set(["closed", "resolved", "archived", "claimed"]);
  const silenciadoFuturo =
    conv.bot_silenced_until === "infinity" ||
    (conv.bot_silenced_until !== null && new Date(conv.bot_silenced_until) > new Date());

  // PERDIDO NÃO RECEBE FOLLOW-UP (dono, 12/12/2026): quem recusou e foi
  // marcado `lost` sai do follow-up e não volta. O cancelamento na marcação
  // (`lead-state.ts`) mata o item pendente; esta leitura barra o que escapou
  // dele (nasceu depois, ou já estava reservado). Só follow-up: a abordagem
  // inicial não muda. Erro de leitura não barra sozinho — o veto do consent
  // abaixo continua valendo, e queimar o item por falha transitória seria
  // punir o lead por um defeito nosso.
  if (
    item.finalidade === "followup" &&
    !estadoDoLead.error &&
    (estadoDoLead.data as { stage?: string } | null)?.stage === "lost"
  ) {
    throw new ProspectingError("followup_lead_perdido", 409, "candidato");
  }

  if (item.finalidade === "followup") {
    // FOLLOW-UP (2 dias depois do envio): a conversa TEM que ter a nossa
    // abordagem (`last_outbound_at`) e NÃO ter resposta (`last_inbound_at`).
    // Respondeu → o follow-up está obsoleto e é CANCELADO — o tick traduz
    // `followup_respondido` para `cancelled`, não `failed`: responder não é
    // defeito do item. Sem a abordagem anterior, não há o que acompanhar.
    //
    // ITEM DO FLUXO (fila única, PR 4): o contato do fluxo de silêncio TEM
    // inbound antigo por construção (ele falou, a equipe respondeu, depois
    // silenciou) — cancelar por qualquer `last_inbound_at` mataria todo
    // toque. Para item vinculado, só cancela resposta DEPOIS que o item
    // nasceu; e não se exige outbound anterior (o fluxo decide o toque).
    // Humano no comando / conversa fechada / silenciada continuam barrando.
    const vinculadoAoFluxo = Boolean(item.followup_enrollment_id);
    const nasceuEm = item.created_at ? new Date(item.created_at).getTime() : null;
    const respondeuDepoisDoItem =
      conv.last_inbound_at !== null &&
      (!vinculadoAoFluxo ||
        nasceuEm === null ||
        new Date(conv.last_inbound_at).getTime() > nasceuEm);
    if (respondeuDepoisDoItem) {
      throw new ProspectingError("followup_respondido", 409, "candidato");
    }
    if (
      (!vinculadoAoFluxo && conv.last_outbound_at === null) ||
      conv.assigned_to_user_id !== null ||
      statusBloqueados.has(conv.status) ||
      silenciadoFuturo
    ) {
      throw new ProspectingError("conversa_nao_elegivel_para_followup", 409);
    }
  } else if (
    conv.last_inbound_at !== null ||
    conv.last_outbound_at !== null ||
    conv.assigned_to_user_id !== null ||
    statusBloqueados.has(conv.status) ||
    silenciadoFuturo
  ) {
    throw new ProspectingError("conversa_nao_elegivel_para_abordagem_fria", 409);
  }

  const veto = motivoDoVetoDoContato(contact.data, {
    internas: [],
    daEquipe: [],
  });
  if (veto && !(item.origin === "site_gerado" && veto.includes("Sem base legal (LGPD)"))) {
    throw new ProspectingError(veto, 409);
  }
}

/**
 * Devolve o item reservado a `pending` SEM queimar tentativa: a
 * reserva incrementa `attempts`, mas adiamento (freio, teto, lote,
 * intervalo, modelo indisponível, campanha pausada, mensagem em fila
 * no canal) não é tentativa de envio. Sem isto o freio preventivo
 * devolvia sem `next_send_at` e o tick de 1min re-reservava o mesmo
 * item queimando attempts em loop (medido 28/dez). `ate` agenda a
 * próxima tentativa — nunca antes da liberação do freio.
 */
async function devolverItemSemQueimarTentativa(
  pool: pg.Pool,
  organizationId: string,
  itemId: string,
  ate: Date | null,
): Promise<void> {
  await pool.query(
    `UPDATE public.prospecting_queue_items
        SET status = 'pending',
            attempts = greatest(attempts - 1, 0),
            next_send_at = coalesce($3::timestamptz, next_send_at),
            updated_at = now()
      WHERE id = $1 AND organization_id = $2`,
    [itemId, organizationId, ate ? ate.toISOString() : null],
  );
}

export async function processarItemFilaB2BNoTick(
  pool: pg.Pool,
  organizationId: string,
  requestId: string,
  agora: Date = new Date(),
): Promise<{ processed: boolean; queueItemId?: string; status?: string; reason?: string }> {
  if (!pool || typeof pool.connect !== "function") {
    return { processed: false, reason: "pool_indisponivel" };
  }

  // 1. Verificação rígida de janela de envio — dos KNOBS DO CANAL
  // (`channel_knobs`: janela, `prospeccaoDias`, domingo), não mais das
  // constantes 8–19h seg–sáb. Sem linha no canal, os defaults reproduzem o
  // comportamento de hoje — nenhuma org muda por não ter configurado nada.
  // O admin passa a ser o controle da janela: o tick OBEDECE o que o admin
  // mandou (via sync); a janela do tenant 2 no admin será corrigida para
  // 8–19h por outro implementador.
  let knobs = await carregarKnobsDaFilaParaTick(pool, organizationId);
  if (!janelaEnvioAbertaSaoPaulo(agora, knobsDaFilaParaJanela(knobs))) {
    return { processed: false, reason: "fora_da_janela_sao_paulo" };
  }

  // 2. Recuperação de itens pendurados em reserved há mais de 10 minutos
  await recuperarItensPresosEmReserved(pool, organizationId, 10).catch(() => 0);

  const client = await pool.connect();
  let item: ReservedQueueItem | null = null;
  let batchState: SendBatchState | null = null;
  // Depois que o envio é aceito e gravado, erro posterior (cadência/kanban)
  // NÃO pode marcar o item failed nem cancelar a inscrição: a mensagem saiu.
  let envioAceito = false;

  try {
    // 3. Reserva do próximo item com lock
    item = await reservarProximoItemFilaB2B(pool, organizationId, requestId);
    if (!item) {
      return { processed: false, reason: "sem_itens_elegiveis" };
    }

    const channelSessionId = item.channel_session_id ?? "default_channel";

    // Os knobs são do CANAL do item: se ele não é o da fonte de fila
    // (lido no passo 1), recarrega para este canal.
    if (item.channel_session_id) {
      knobs = await carregarKnobsDaFilaParaTick(pool, organizationId, item.channel_session_id);
    }
    const janela = knobsDaFilaParaJanela(knobs);

    // 4. Cadência anti-ban: verifica se o lote/canal está em intervalo ou pausa
    batchState = await obterOuCriarLoteAtivo(client, organizationId, channelSessionId);

    if (batchState.pauseUntil && batchState.pauseUntil > agora) {
      // Em pausa de lote: devolve o item para pending com next_send_at
      await devolverItemSemQueimarTentativa(pool, organizationId, item.id, batchState.pauseUntil);
      await retornarAoFluxo(
        pool,
        item,
        { kind: "deferred", until: batchState.pauseUntil, reason: "lote_em_pausa_anti_ban" },
        requestId,
      );
      return { processed: false, queueItemId: item.id, reason: "lote_em_pausa_anti_ban" };
    }

    if (batchState.nextSendAt && batchState.nextSendAt > agora) {
      // Em intervalo entre mensagens: devolve para pending com next_send_at
      await devolverItemSemQueimarTentativa(pool, organizationId, item.id, batchState.nextSendAt);
      await retornarAoFluxo(
        pool,
        item,
        {
          kind: "deferred",
          until: batchState.nextSendAt,
          reason: "intervalo_entre_mensagens_anti_ban",
        },
        requestId,
      );
      return {
        processed: false,
        queueItemId: item.id,
        reason: "intervalo_entre_mensagens_anti_ban",
      };
    }

    // 5. Execução do envio real — escrito pelo agente na hora (rewire)
    if (item.campaign_id && item.contact_id && item.conversation_id && item.channel_session_id) {
      const admin = createAdminClient();
      const boundary = await readServiceBoundarySupabase(
        admin,
        organizationId,
        item.conversation_id,
      );
      await assertServiceBoundarySupabase(admin, boundary);

      await validarEnvioItemFilaB2B(admin, item);

      // O AGENTE VEM DA CAMPANHA (conserto multi-tenant): o SDR é o do
      // próprio tenant (`config.agent_id` da campanha do item); sem agente
      // na campanha, cai para o mapa fixo por origem. O agent_id gravado no
      // item NÃO decide — os itens antigos carregam o 22222222 e se curam
      // sozinhos na próxima tentativa, sem conserto de dados.
      // Atendimento é do agente (dono, 31/dez): `texto_fixo` legado/fluxo
      // nunca é enviado nem injetado no brief. Ele só marca que houve um
      // toque agendado; quem escreve é o agente da campanha, na hora.
      const configCampanha = await lerConfigAgenteDaCampanha(
        pool,
        organizationId,
        item.campaign_id,
      );
      const agenteDaCampanha = configCampanha.agentId;
      const agenteResolvido = resolverAgenteDaFila(agenteDaCampanha, item.origin);
      const agentId = agenteDoTick({
        agenteGravado: item.agent_id,
        agenteResolvido,
        experimento: configCampanha.experimento,
      });
      if (agentId === null) {
        await marcarStatusFilaB2B(pool, organizationId, item.id, "failed", requestId, {
          erro: "origem_sem_agente",
        });
        await retornarAoFluxo(
          pool,
          item,
          { kind: "skipped", reason: "origem_sem_agente" },
          requestId,
        );
        return {
          processed: true,
          queueItemId: item.id,
          status: "failed",
          reason: "origem_sem_agente",
        };
      }

      // TETO DIÁRIO (rewire): a campanha já tem daily_limit; a fila passa a
      // respeitá-lo. Atingido, o item volta para pending e tenta amanhã — o
      // teto não falha o item.
      // Follow-up fora do teto de novas (dono, 28/dez): não consome
      // vaga e não espera o teto bater para sair.
      const teto =
        item.finalidade === "followup"
          ? { atingido: false, limite: 0, enviados: 0 }
          : await tetoDiarioAtingido(pool, organizationId, item.campaign_id);
      if (teto.atingido) {
        const proximaJanela = calcularProximoEnvioNaJanela(agora, 12 * 3600, janela);
        await devolverItemSemQueimarTentativa(pool, organizationId, item.id, proximaJanela);
        logger.info("[fila-b2b] teto diário da campanha atingido; item adiado", {
          organization_id: organizationId,
          queue_item_id: item.id,
          campanha_id: item.campaign_id,
          limite_diario: teto.limite,
          enviados_hoje: teto.enviados,
          proxima_tentativa: proximaJanela.toISOString(),
        });
        await retornarAoFluxo(
          pool,
          item,
          { kind: "deferred", until: proximaJanela, reason: "teto_diario_atingido" },
          requestId,
        );
        return { processed: false, queueItemId: item.id, reason: "teto_diario_atingido" };
      }

      // A MENSAGEM É ESCRITA PELO AGENTE NA HORA, sempre. Sem modelo/API,
      // nada sai: o item volta para pending e tenta em 15 min.
      const primeiraMensagem =
        item.finalidade === "followup"
          ? await lerUltimaMensagemEnviada(pool, organizationId, item.conversation_id)
          : null;
      // Item indicado: o brief leva quem passou, de qual empresa e quem foi
      // indicado — composto do jsonb do item + título do lead + nome do
      // contato. Sem contexto, o brief segue pelo ramo normal (o site).
      const indicacao =
        item.origin === "contato_indicado" && item.indicacao
          ? await comporIndicacaoParaBrief(pool, organizationId, item)
          : null;
      const abordagem = await gerarAbordagemDaFila(pool, {
        organizationId,
        agentId,
        contactId: item.contact_id,
        leadId: item.lead_id,
        finalidade: item.finalidade,
        siteUrl: item.site_url,
        primeiraMensagem,
        ...(indicacao ? { indicacao } : {}),
        ...(typeof item.indicacao?.objetivo_passo === "string"
          ? { objetivoPasso: item.indicacao.objetivo_passo }
          : {}),
        ...(item.finalidade === "followup"
          ? {
              diasDesdeAbordagem: await lerFollowUpDiasDaCampanha(
                pool,
                organizationId,
                item.campaign_id,
              ),
            }
          : {}),
        requestId,
      });
      if (!abordagem.ok) {
        // SEM AGENTE PUBLICADO NA ORG: defeito de configuração, não
        // transitório — voltar para pending a cada 15 min nunca conserta
        // (foi assim que o 82 tentou 14 vezes sem erro gravado). O item
        // FALHA visível (status + evento com o motivo + log de erro) e pode
        // ser reenfileirado depois que a org ganhar um agente publicado.
        // VALIDADOR DO ÂNGULO / SEM NOME: a mensagem NÃO sai (reescreveu uma
        // vez e falhou de novo, ou tenant sem nome configurado). Item falha
        // visível com o motivo — adiar 15 min regeneraria o mesmo defeito.
        if (abordagem.reason === "validacao" || abordagem.reason === "sem_nome_agente") {
          const erro =
            abordagem.reason === "validacao"
              ? `validacao_angulo:${(abordagem.motivos ?? []).map((m) => m.codigo).join(",")}`
              : "sem_nome_agente";
          await marcarStatusFilaB2B(pool, organizationId, item.id, "failed", requestId, { erro });
          logger.error(
            "[fila-b2b] abordagem barrada pelo validador do ângulo; item marcado failed",
            {
              organization_id: organizationId,
              queue_item_id: item.id,
              campanha_id: item.campaign_id,
              erro,
            },
          );
          await retornarAoFluxo(pool, item, { kind: "skipped", reason: erro }, requestId);
          return { processed: true, queueItemId: item.id, status: "failed", reason: erro };
        }
        if (abordagem.reason === "sem_agente_publicado") {
          await marcarStatusFilaB2B(pool, organizationId, item.id, "failed", requestId, {
            erro: "sem_agente_publicado",
          });
          logger.error("[fila-b2b] agente sem versão publicada na org; item marcado failed", {
            organization_id: organizationId,
            queue_item_id: item.id,
            campanha_id: item.campaign_id,
            agente_id: agentId,
          });
          await retornarAoFluxo(
            pool,
            item,
            { kind: "skipped", reason: "sem_agente_publicado" },
            requestId,
          );
          return {
            processed: true,
            queueItemId: item.id,
            status: "failed",
            reason: "sem_agente_publicado",
          };
        }
        const adiado = calcularProximoEnvioNaJanela(agora, 900, janela);
        await devolverItemSemQueimarTentativa(pool, organizationId, item.id, adiado);
        logger.info("[fila-b2b] abordagem não gerada; item adiado 15 min", {
          organization_id: organizationId,
          queue_item_id: item.id,
          motivo: abordagem.reason,
          proxima_tentativa: adiado.toISOString(),
        });
        await retornarAoFluxo(
          pool,
          item,
          { kind: "deferred", until: adiado, reason: "modelo_indisponivel" },
          requestId,
        );
        return { processed: false, queueItemId: item.id, reason: "modelo_indisponivel" };
      }

      // CARIMBO DE PERTENCIMENTO (conserto 15/dez): o worker clássico carimba
      // `ai_authorized_at` antes de abordar; a fila única não carimbava. Em
      // canal allowlist/pertencimento (número compartilhado), a resposta do
      // lead caía em `sem_autorizacao` e ninguém respondia — medido na The
      // Vidros (tenant 6): abordada 12:57, respondeu 12:59, silêncio.
      // Carimba ANTES do envio (a resposta pode chegar em segundos) e
      // respeita a marca permanente: `ai_opt_out` casa 0 linhas e o item
      // falha como candidato, sem enviar — mesma régua do worker clássico.
      const carimbo = await pool.query<{ id: string }>(
        `UPDATE public.contacts
            SET ai_authorized_at = now(), ai_authorized_reason = $3, updated_at = now()
          WHERE organization_id = $1 AND id = $2 AND ai_opt_out = false
          RETURNING id`,
        [organizationId, item.contact_id, `campanha:${item.campaign_id}`],
      );
      if (!carimbo.rows[0]) {
        throw new ProspectingError("A IA não pode atender este contato.", 409, "candidato");
      }

      // BOLHAS FÍSICAS, MÁXIMO 2 NO CÓDIGO (dono, 28/dez): a regra de
      // 2 bolhas era só prompt e o código permitia 3+. No caminho SDR
      // gerado, parágrafos além do segundo seguem juntos na última
      // bolha (`splitForSend`) — nada do texto se perde. A 1ª leva a
      // idempotência do item; as demais não repetem o id.
      const bolhasDaAbordagem =
        abordagem.ok && abordagem.anguloPatch
          ? splitForSend(abordagem.texto, true, Number.POSITIVE_INFINITY, 2)
          : [abordagem.texto];
      const itemIdEnvio = item.id;
      const conversaEnvio = item.conversation_id;
      const enviarBolha = (body: string, primeira: boolean) =>
        sendMessageHandler(
          admin,
          {
            organization_id: organizationId,
            actor: { type: "ai_agent", id: agentId, role: "ai_operator" },
            requestId,
            serviceBoundary: boundary ?? undefined,
            ...(primeira ? { internalMessageId: itemIdEnvio } : {}),
          },
          {
            conversation_id: conversaEnvio,
            type: "text",
            body,
          },
        );
      const msg = await enviarBolha(bolhasDaAbordagem[0] ?? abordagem.texto, true);

      // BUG SENT × FAILED (H2O): o `sendMessageHandler` devolve a linha da
      // mensagem — e ela pode nascer `failed` (ex.: número sem WhatsApp).
      // Marcar `sent` sem olhar o status escondia a falha real. Falha de
      // envio falha o ITEM (com o motivo do canal) e não avança a cadência.
      if (msg.status === "failed") {
        const motivo = msg.error_code ?? msg.error_message ?? "envio_falhou";
        await marcarStatusFilaB2B(pool, organizationId, item.id, "failed", requestId, {
          erro: motivo,
        });
        logger.error("[fila-b2b] envio falhou no canal; item marcado failed, não sent", {
          organization_id: organizationId,
          queue_item_id: item.id,
          motivo,
        });
        // CIRCUITO DE RETORNO (H2O, Parte 5): número sem WhatsApp → avisa a
        // FraLib para o card sair da FILA (`sem_whatsapp`). Mesmo padrão do
        // hook de follow-up: fire-and-forget + rastro, e a ponte NUNCA
        // derruba o tick. Best-effort: enquanto a FraLib não aceitar o
        // stage (PR do vocabulário no fralib-core), o 422 só registra e
        // segue — o item já está `failed` com o motivo, com ou sem ponte.
        if (motivo === "numero_sem_whatsapp") {
          const idDoItem = item.id;
          const leadDoItem = item.lead_id;
          void (async () => {
            const resultado = await notificarEventoDaPonte(
              pool,
              organizationId,
              { crmLeadId: leadDoItem, queueItemId: idDoItem },
              { tipo: "numero_sem_whatsapp" },
            );
            await registrarRastroDaPonte(
              pool,
              organizationId,
              idDoItem,
              requestId,
              resultado.ok,
              "sem_whatsapp",
            );
          })().catch(() => {});
        }
        await retornarAoFluxo(pool, item, { kind: "skipped", reason: motivo }, requestId);
        return { processed: true, queueItemId: item.id, status: "failed", reason: motivo };
      }

      // `queued` NÃO É ENVIO: o canal aceita a mensagem na fila SEM entregar
      // (sessão fora do ar, número sem WhatsApp) e o item marcava 'sent' sem
      // nada sair. `queued`, `sending` e qualquer status que não seja um dos
      // terminais de entrega devolvem o item a `pending` — sem queimar a
      // tentativa, sem avançar a cadência, sem agendar follow-up. Só `sent`,
      // `delivered` e `read` contam como envio aceito.
      if (msg.status !== "sent" && msg.status !== "delivered" && msg.status !== "read") {
        await devolverItemSemQueimarTentativa(
          pool,
          organizationId,
          item.id,
          new Date(agora.getTime() + 5 * 60_000),
        );
        logger.warn("[fila-b2b] mensagem ficou em fila no canal; item devolvido a pending", {
          organization_id: organizationId,
          queue_item_id: item.id,
          status_no_canal: msg.status,
        });
        await retornarAoFluxo(
          pool,
          item,
          {
            kind: "deferred",
            until: new Date(agora.getTime() + 5 * 60_000),
            reason: "mensagem_em_fila_no_canal",
          },
          requestId,
        );
        return { processed: false, queueItemId: item.id, reason: "mensagem_em_fila_no_canal" };
      }

      // Bolhas seguintes: a 1ª já foi aceita, então falha aqui é abordagem
      // parcial registrada — nunca reenvia o conjunto (duplicaria a 1ª).
      for (const bolha of bolhasDaAbordagem.slice(1)) {
        await new Promise((resolve) => setTimeout(resolve, 1200));
        try {
          const seguinte = await enviarBolha(bolha, false);
          if (
            seguinte.status !== "sent" &&
            seguinte.status !== "delivered" &&
            seguinte.status !== "read"
          ) {
            logger.warn(
              "[fila-b2b] bolha seguinte da abordagem não confirmada; abordagem parcial",
              {
                organization_id: organizationId,
                queue_item_id: item.id,
                status_no_canal: seguinte.status,
              },
            );
            break;
          }
        } catch (err) {
          logger.warn("[fila-b2b] bolha seguinte da abordagem lançou; abordagem parcial", {
            organization_id: organizationId,
            queue_item_id: item.id,
            error: err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160),
          });
          break;
        }
      }

      const externalId = msg.external_id ?? msg.id ?? `sent-${randomUUID()}`;
      await registrarEnvioAceitoFilaB2B(pool, organizationId, item.id, externalId, requestId);
      envioAceito = true;
      // Estado por desfecho do ângulo: só agora, com o envio aceito no canal.
      if (abordagem.ok && abordagem.anguloPatch) {
        // Indicado: estado no contato dele, não no card da empresa.
        if (item.origin === "contato_indicado" && item.contact_id) {
          await gravarEstadoAnguloContato(
            pool,
            organizationId,
            item.contact_id,
            abordagem.anguloPatch,
          );
        } else {
          await gravarEstadoAngulo(pool, organizationId, item.lead_id, abordagem.anguloPatch);
        }
      }

      // PACING_LEDGER (fila única, item 2): o envio da fila passa a contar
      // no livro do número — sem isto os tetos do agente/fluxo seguiam cegos
      // à fila (30 envios/dia geravam 1 linha no ledger). `abordagem: false`
      // no follow-up para não gastar o teto de abordagem (`tetoSoAbordagem`
      // / `followupDailyCap` contam o disparo certo). Best-effort: o envio
      // já foi aceito; falhar aqui não pode derrubar o tick nem a cadência.
      // Sem `channel_session_id` no item não há linha a escrever (o `recordSend`
      // exige o uuid da sessão) — o envio segue sem contabilizar.
      if (item.channel_session_id) {
        try {
          await recordSend(pool, organizationId, item.channel_session_id, agora, {
            abordagem: item.finalidade !== "followup",
          });
        } catch (err) {
          logger.warn("[fila-b2b] envio não contabilizado no pacing_ledger", {
            organization_id: organizationId,
            queue_item_id: item.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // FILA ÚNICA (PR 4): a inscrição avança pelo retorno da fila — sem
      // isto ela fica em recheck até o dead-man e o toque 2 nunca nasce.
      await retornarAoFluxo(pool, item, { kind: "sent" }, requestId);

      // A CONVERSA NASCE GRUDADA NO AGENTE (rewire): grava o agente da
      // origem como ativo desde o envio — é o que faz a resposta voltar para
      // quem abordou (sticky), e o degrau de origem do `resolve-turn-agent`
      // garante mesmo quando o classificador discordar.
      await pool
        .query(
          `UPDATE public.conversations
           SET active_ai_agent_id = $3, active_agent_set_at = now(),
               metadata = coalesce(metadata, '{}'::jsonb)
                 || jsonb_build_object('prospecting_campaign_id', $4::text),
               updated_at = now()
           WHERE id = $1 AND organization_id = $2`,
          [item.conversation_id, organizationId, agentId, item.campaign_id],
        )
        .catch(() => {});

      // KANBAN AUTOMÁTICO, PARTE C (item 2): o envio com sucesso marca
      // `contacted` no harness e o espelho leva o card para Abordado D0. O
      // lead já nasceu em Lead Capturado (migration 9525), então o quadro
      // mostra "na fila" → "abordado" no envio. Só chega aqui quem enviou de
      // verdade: o ramo `msg.status === "failed"` retornou antes, e o `catch`
      // que marca `failed` está fora. Best-effort e aguardado: a função nunca
      // lança (transição inválida = já avançado; espelho recusado = warn), e
      // o `.catch` é só o cinto — o envio já foi aceito e a cadência não pode
      // morrer por causa do quadro.
      await marcarAbordadoNoKanban(
        pool,
        { supabase: admin },
        {
          organizationId,
          agentId,
          contactId: item.contact_id,
          leadId: item.lead_id,
          queueItemId: item.id,
          requestId,
        },
      ).catch(() => {});

      // KANBAN AUTOMÁTICO, PARTE C (item 3): o follow-up enviado deixa uma
      // linha na timeline do card (`followup_sent`) — e o selo de follow-up
      // some junto, porque não há mais item pendente para aquele lead.
      if (item.finalidade === "followup") {
        await registrarFollowUpEnviadoNoCard(admin, {
          organizationId,
          agentId,
          contactId: item.contact_id,
          leadId: item.lead_id,
          queueItemId: item.id,
          requestId,
        }).catch(() => {});
      }

      // PONTE PARA O KANBAN (C1): follow-up enviado → stage `f1` na FraLib.
      // O envio da ABORDAGEM não muda o stage (o lead já nasce em FILA como
      // `pendente_wpp`). Best-effort com rastro: a ponte NUNCA derruba o
      // envio — falha vira evento `ponte_kanban_falhou` + log, e o tick segue.
      // Fire-and-forget de propósito: o envio já foi aceito; esperar a FraLib
      // aqui só atrasaria a cadência.
      if (item.finalidade === "followup") {
        const idDoItem = item.id;
        const leadDoItem = item.lead_id;
        void (async () => {
          const resultado = await notificarEventoDaPonte(
            pool,
            organizationId,
            { crmLeadId: leadDoItem, queueItemId: idDoItem },
            { tipo: "followup_enviado" },
          );
          await registrarRastroDaPonte(
            pool,
            organizationId,
            idDoItem,
            requestId,
            resultado.ok,
            "f1",
          );
        })().catch(() => {});
      }

      // 6. Avança o lote e programa o próximo envio com jitter humano
      // (ritmo dos knobs do canal: throttle + jitter)
      const { proximoEnvio } = await avancarCadenciaAposEnvio(
        client,
        organizationId,
        channelSessionId,
        batchState,
        agora,
        knobs,
      );

      // Programa next_send_at no próximo item pendente da fila
      await pool.query(
        `UPDATE public.prospecting_queue_items
         SET next_send_at = $2, updated_at = now()
         WHERE organization_id = $1 AND status = 'pending' AND next_send_at IS NULL`,
        [organizationId, proximoEnvio.toISOString()],
      );

      logger.info("[fila-b2b] envio real concluído no tick", {
        organization_id: organizationId,
        queue_item_id: item.id,
        external_id: externalId,
        lead_id: item.lead_id,
        agente_id: agentId,
        finalidade: item.finalidade,
        proximo_envio: proximoEnvio.toISOString(),
      });

      // 7. Follow-up: `followup_days` depois do envio (knob da campanha,
      // default 2), se não responder. Só a abordagem agenda follow-up — o
      // follow-up não agenda outro.
      if (item.finalidade === "abordagem_inicial" && !item.followup_enrollment_id) {
        // O id vai para uma const antes do `.catch`: dentro do callback o
        // TypeScript não mantém o narrowing de `item` (que é nullable).
        const idDoItem = item.id;
        await agendarFollowUpFilaB2B(pool, item, requestId, agora).catch((err) => {
          logger.warn("[fila-b2b] follow-up não agendado; a abordagem já saiu", {
            organization_id: organizationId,
            queue_item_id: idDoItem,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }

      return { processed: true, queueItemId: item.id, status: "sent" };
    } else {
      await marcarStatusFilaB2B(pool, organizationId, item.id, "failed", requestId, {
        erro: "dados_de_envio_incompletos",
      });
      await retornarAoFluxo(
        pool,
        item,
        { kind: "skipped", reason: "dados_de_envio_incompletos" },
        requestId,
      );
      return {
        processed: true,
        queueItemId: item.id,
        status: "failed",
        reason: "dados_de_envio_incompletos",
      };
    }
  } catch (err) {
    if (item) {
      if (ehFreioPreventivoError(err)) {
        // Freio preventivo: o número está em risco e o proativo pausou na
        // porta de envio. Item volta a pending e adia até a retomada — sem
        // marcar failed nem queimar a abordagem.
        await devolverItemSemQueimarTentativa(pool, organizationId, item.id, err.liberaEm).catch(
          () => {},
        );
        await retornarAoFluxo(
          pool,
          item,
          { kind: "deferred", until: err.liberaEm, reason: `freio_preventivo:${err.motivo}` },
          requestId,
        );
        return { processed: false, queueItemId: item.id, reason: "freio_preventivo" };
      }
      if (err instanceof OrgNaoOperanteError) {
        // Organização parada: a porta de saída lança ANTES de qualquer envio.
        // O item volta a 'pending' sem contar tentativa nem registrar 'failed',
        // para que possa ser enviado normalmente quando a organização for reativada.
        await devolverItemSemQueimarTentativa(
          pool,
          organizationId,
          item.id,
          new Date(agora.getTime() + 24 * 3600_000),
        ).catch(() => {});
        await retornarAoFluxo(
          pool,
          item,
          {
            kind: "deferred",
            until: new Date(agora.getTime() + 24 * 3600_000),
            reason: "organizacao_nao_operante",
          },
          requestId,
        );
        throw err;
      }
      if (
        err instanceof ProspectingError &&
        err.message === MOTIVO_WHATSAPP_NAO_CONFIRMADO
      ) {
        // Não confirmado não aborda nem morre: volta a pending adiado
        // para a varredura confirmar, sem travar os próximos.
        await devolverItemSemQueimarTentativa(
          pool,
          organizationId,
          item.id,
          new Date(agora.getTime() + 3600_000),
        ).catch(() => {});
        return {
          processed: false,
          queueItemId: item.id,
          reason: MOTIVO_WHATSAPP_NAO_CONFIRMADO,
        };
      }
      if (
        err instanceof ProspectingError &&
        (err.message === "followup_respondido" ||
          err.message === "followup_lead_perdido" ||
          err.message === MOTIVO_LEAD_ANTIGO ||
          err.message === MOTIVO_SEM_TELEFONE ||
          err.message === MOTIVO_SEM_WHATSAPP)
      ) {
        // O lead respondeu (ou foi marcado perdido): o follow-up está obsoleto
        // e é CANCELADO, não falho — e não é erro do tick: retorna, sem relançar.
        // Sem telefone/sem WhatsApp idem: perdido definitivo, próximo avança.
        await marcarStatusFilaB2B(pool, organizationId, item.id, "cancelled", requestId, {
          motivo: err.message,
        }).catch(() => {});
        if (err.message === MOTIVO_SEM_TELEFONE || err.message === MOTIVO_SEM_WHATSAPP) {
          void notificarEventoDaPonte(
            pool,
            organizationId,
            { crmLeadId: item.lead_id, contactId: item.contact_id, queueItemId: item.id },
            {
              tipo:
                err.message === MOTIVO_SEM_TELEFONE
                  ? "numero_sem_telefone"
                  : "numero_sem_whatsapp",
            },
          ).catch(() => {});
        }
        return {
          processed: true,
          queueItemId: item.id,
          status: "cancelled",
          reason: err.message,
        };
      }
      if (
        err instanceof ProspectingError &&
        err.message === "campanha_pausada_ou_dados_indisponiveis"
      ) {
        // A CAMPANHA PAUSOU ENTRE A RESERVA E O ENVIO (o botão no admin, ou
        // o próprio tick na pausa automática): o item NÃO falhou — volta a
        // `pending` para a próxima rodada, quando a campanha voltar. Sem
        // isto, o erro caía no catch geral e o item era marcado 'failed' por
        // um motivo que não é dele (o tick pausava e queimava 1 item no
        // mesmo tick). Só vale quando a campanha ESTÁ pausada — campanha
        // ainda `running` com dado faltando (agente, contato) não é pausa:
        // cai no caminho geral abaixo e falha como antes.
        const campanha = await pool
          .query<{ status: string }>(
            "select status from prospecting_campaigns where organization_id=$1 and id=$2",
            [organizationId, item.campaign_id],
          )
          .catch(() => ({ rows: [] as Array<{ status: string }> }));
        if (campanha.rows[0]?.status === "paused") {
          await devolverItemSemQueimarTentativa(
            pool,
            organizationId,
            item.id,
            new Date(agora.getTime() + 24 * 3600_000),
          ).catch(() => {});
          logger.info("[fila-b2b] campanha pausou no meio do envio; item devolvido a pending", {
            organization_id: organizationId,
            queue_item_id: item.id,
            campanha_id: item.campaign_id,
          });
          await retornarAoFluxo(
            pool,
            item,
            {
              kind: "deferred",
              until: new Date(agora.getTime() + 24 * 3600_000),
              reason: "campanha_pausada",
            },
            requestId,
          );
          return { processed: false, queueItemId: item.id, reason: "campanha_pausada" };
        }
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      if (envioAceito) {
        // A mensagem saiu e o item já está sent: erro daqui para frente é da
        // cadência/kanban, não do envio. Não marca failed, não cancela a
        // inscrição — devolve sent e deixa o erro no log.
        logger.error("[fila-b2b] erro depois do envio aceito; item segue sent", {
          organization_id: organizationId,
          queue_item_id: item.id,
          error: errMsg,
        });
        await retornarAoFluxo(pool, item, { kind: "sent" }, requestId);
        return { processed: true, queueItemId: item.id, status: "sent" };
      }
      await marcarStatusFilaB2B(pool, organizationId, item.id, "failed", requestId, {
        erro: errMsg,
      }).catch(() => {});
      await retornarAoFluxo(pool, item, { kind: "skipped", reason: errMsg }, requestId);
      logger.error("[fila-b2b] falha no envio real do item", {
        organization_id: organizationId,
        queue_item_id: item.id,
        error: errMsg,
      });
    }
    throw err;
  } finally {
    client.release();
  }
}
