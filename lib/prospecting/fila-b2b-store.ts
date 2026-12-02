import type pg from "pg";
import { randomUUID } from "node:crypto";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";
import { assertServiceBoundarySupabase, readServiceBoundarySupabase } from "@/lib/atendimento/origem";
import {
  COLUNAS_DO_CONTATO,
  motivoDoVetoDoContato,
} from "./guard";
import { ProspectingError } from "./provider";
import { ehOperante, OrgNaoOperanteError } from "@/lib/organizacao/operante";
import { sendMessageHandler } from "@/app/api/v1/messages/_handler";
import { marcaDaSaida } from "@/lib/branding/saida";
import {
  PRIORIDADE_POR_ORIGEM,
  gerarIdempotencyKey,
  validarOrigemParaTenant,
  sortearIntervaloMensagemSegundos,
  sortearPausaLoteSegundos,
  sortearTamanhoLote,
  janelaEnvioAbertaSaoPaulo,
  calcularProximoEnvioNaJanela,
  garantirMinutoESegundoDiferentes,
  type OrigemFilaB2B,
} from "./fila-b2b-regras";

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
  finalidade?: string;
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
  priority: number;
  campaign_id: string | null;
  channel_session_id: string | null;
  agent_id: string | null;
  contact_id: string | null;
  conversation_id: string | null;
  site_url: string | null;
  external_id: string | null;
  attempts: number;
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
 * Ingere um item na Fila B2B de forma transacional e idempotente:
 * 1) valida isolamento de tenant (somente Tenant 2 aceita hunter_b2b/superadmin_pendente);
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
    return { created: false, queueItemId: null, legalBasisId: null, reason: "tenant_origin_forbidden" };
  }

  const idempotencyKey = gerarIdempotencyKey(
    input.tenantId,
    input.origin,
    input.leadId,
    input.finalidade ?? "abordagem_inicial",
  );
  const priority = PRIORIDADE_POR_ORIGEM[input.origin];

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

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
      return { created: false, queueItemId: null, legalBasisId: null, reason: "legal_basis_missing" };
    }

    const initialStatus = legalBasis.revoked_at ? "blocked_lgpd" : "pending";

    // DEDUPE POR (org, lead, campanha) — lição do I9 duplicado: a chave de
    // idempotência mudou de formato entre a entrega original (`fralib-real-…`)
    // e o reenvio (`2:site_gerado:…`), e o `ON CONFLICT (idempotency_key)` não
    // viu que era o mesmo lead na mesma campanha. Um item ainda ATIVO
    // (pending/reserved — vai ser enviado) para o mesmo lead+campaign barra
    // o segundo enqueue, qualquer que seja o formato da chave. `failed` e
    // `sent` NÃO barram: um item falho pode ser reenfileirado depois do
    // conserto, e um enviado pode ganhar outra abordagem (finalidade
    // diferente) — esses seguem dedupando só pela chave.
    if (input.campaignId) {
      const ativo = await client.query<{ id: string }>(
        `SELECT id FROM public.prospecting_queue_items
           WHERE organization_id = $1 AND lead_id = $2 AND campaign_id = $3
             AND status IN ('pending', 'reserved')
           LIMIT 1`,
        [input.organizationId, input.leadId, input.campaignId],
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
         organization_id, tenant_id, lead_id, origin, priority, status,
         campaign_id, channel_session_id, agent_id, contact_id, conversation_id,
         site_url, legal_basis_id, idempotency_key
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id`,
      [
        input.organizationId,
        input.tenantId,
        input.leadId,
        input.origin,
        priority,
        initialStatus,
        input.campaignId ?? null,
        input.channelSessionId ?? null,
        input.agentId ?? null,
        input.contactId ?? null,
        input.conversationId ?? null,
        input.siteUrl ?? null,
        legalBasis.id,
        idempotencyKey,
      ],
    );

    const inserted = itemRes.rows[0];
    if (!inserted) {
      await client.query("COMMIT");
      return { created: false, queueItemId: null, legalBasisId: legalBasis.id, reason: "duplicate_idempotency_key" };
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
        JSON.stringify({ priority, origin: input.origin }),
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
  const res = await pool.query(
    `UPDATE public.prospecting_queue_items
     SET status = CASE WHEN attempts >= 3 THEN 'failed' ELSE 'pending' END,
         updated_at = now()
     WHERE organization_id = $1
       AND status = 'reserved'
       AND reserved_at < now() - ($2 || ' minutes')::interval
     RETURNING id`,
    [organizationId, String(timeoutMinutes)],
  );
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
): Promise<{ proximoEnvio: Date; loteFechado: boolean }> {
  const novasMensagens = batch.messagesInBatch + 1;
  if (novasMensagens >= batch.targetBatchSize) {
    // Lote concluído: pausa de 10 a 15 min (600 a 900s) com variação humana anti-padrão
    const pausaSegundos = sortearPausaLoteSegundos();
    let dataPausa = calcularProximoEnvioNaJanela(agora, pausaSegundos);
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
    // Dentro do lote: intervalo entre mensagens de 3 a 4 min (180 a 240s)
    const intervaloSegundos = sortearIntervaloMensagemSegundos();
    let dataProximo = calcularProximoEnvioNaJanela(agora, intervaloSegundos);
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
         SELECT q.id
         FROM public.prospecting_queue_items q
         JOIN public.prospecting_legal_bases b ON b.id = q.legal_basis_id
         WHERE q.organization_id = $1
           AND q.status = 'pending'
           AND q.external_id IS NULL
           AND b.revoked_at IS NULL
           AND (q.next_send_at IS NULL OR q.next_send_at <= now())
         ORDER BY q.priority DESC, q.created_at ASC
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
       RETURNING q.id, q.organization_id, q.tenant_id, q.lead_id, q.origin, q.priority,
                 q.campaign_id, q.channel_session_id, q.agent_id, q.contact_id,
                 q.conversation_id, q.site_url, q.external_id, q.attempts`,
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
       RETURNING id, organization_id`,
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
    return items.rowCount ?? 0;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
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
 * Consome efetivamente o próximo item da Fila B2B dentro da rodada de tickProspecting:
 * 1. Respeita estritamente a janela 08:00–19:00 America/Sao_Paulo (seg–sáb, domingo suspenso);
 * 2. Recupera automaticamente itens presos em 'reserved' (>10min);
 * 3. Valida cadência anti-ban na tabela prospecting_send_batches (pausas entre mensagens e lotes);
 * 4. Reserva atomicamente via FOR UPDATE SKIP LOCKED;
 * 5. Se houver dados de envio (conversation_id e canal), executa o envio real via sendMessageHandler
 *    com assertServiceBoundarySupabase e assertProspectingDelivery;
 * 6. Registra external_id e status 'sent' ou marca status de falha com evento auditável.
 */
export async function validarEnvioItemFilaB2B(
  db: ReturnType<typeof createAdminClient>,
  item: ReservedQueueItem,
): Promise<void> {
  if (!item.campaign_id || !item.contact_id || !item.conversation_id || !item.channel_session_id) {
    throw new ProspectingError("dados_de_envio_incompletos", 409);
  }

  const [campaign, contact, conversation, organizacao, fonteFila] = await Promise.all([
    db
      .from("prospecting_campaigns")
      .select("status")
      .eq("organization_id", item.organization_id)
      .eq("id", item.campaign_id)
      .maybeSingle(),
    db
      .from("contacts")
      .select(COLUNAS_DO_CONTATO)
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
  ]);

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

  if (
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
  if (
    veto &&
    !(item.origin === "site_gerado" && veto.includes("Sem base legal (LGPD)"))
  ) {
    throw new ProspectingError(veto, 409);
  }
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

  // 1. Verificação rígida de janela de envio
  if (!janelaEnvioAbertaSaoPaulo(agora)) {
    return { processed: false, reason: "fora_da_janela_sao_paulo" };
  }

  // 2. Recuperação de itens pendurados em reserved há mais de 10 minutos
  await recuperarItensPresosEmReserved(pool, organizationId, 10).catch(() => 0);

  const client = await pool.connect();
  let item: ReservedQueueItem | null = null;
  let batchState: SendBatchState | null = null;

  try {
    // 3. Reserva do próximo item com lock
    item = await reservarProximoItemFilaB2B(pool, organizationId, requestId);
    if (!item) {
      return { processed: false, reason: "sem_itens_elegiveis" };
    }

    const channelSessionId = item.channel_session_id ?? "default_channel";

    // 4. Cadência anti-ban: verifica se o lote/canal está em intervalo ou pausa
    batchState = await obterOuCriarLoteAtivo(client, organizationId, channelSessionId);

    if (batchState.pauseUntil && batchState.pauseUntil > agora) {
      // Em pausa de lote: devolve o item para pending com next_send_at
      await pool.query(
        `UPDATE public.prospecting_queue_items
         SET status = 'pending', next_send_at = $3, updated_at = now()
         WHERE id = $1 AND organization_id = $2`,
        [item.id, organizationId, batchState.pauseUntil.toISOString()],
      );
      return { processed: false, queueItemId: item.id, reason: "lote_em_pausa_anti_ban" };
    }

    if (batchState.nextSendAt && batchState.nextSendAt > agora) {
      // Em intervalo entre mensagens: devolve para pending com next_send_at
      await pool.query(
        `UPDATE public.prospecting_queue_items
         SET status = 'pending', next_send_at = $3, updated_at = now()
         WHERE id = $1 AND organization_id = $2`,
        [item.id, organizationId, batchState.nextSendAt.toISOString()],
      );
      return { processed: false, queueItemId: item.id, reason: "intervalo_entre_mensagens_anti_ban" };
    }

    // 5. Execução do envio real
    if (item.campaign_id && item.contact_id && item.conversation_id && item.channel_session_id) {
      const admin = createAdminClient();
      const boundary = await readServiceBoundarySupabase(admin, organizationId, item.conversation_id);
      await assertServiceBoundarySupabase(admin, boundary);

      await validarEnvioItemFilaB2B(admin, item);

      const marca = await marcaDaSaida(organizationId, { semMemo: true });

      const corpoMensagem = item.site_url
        ? `Olá! Conforme conversamos, segue o link exclusivo do seu site já publicado: ${item.site_url}\nFicou excelente!`
        : `Olá! Sou da equipe ${marca.nome}. Gostaria de apresentar uma oportunidade exclusiva para sua empresa.`;

      const msg = await sendMessageHandler(
        admin,
        {
          organization_id: organizationId,
          actor: { type: "ai_agent", id: item.id, role: "ai_operator" },
          requestId,
          serviceBoundary: boundary ?? undefined,
          internalMessageId: item.id,
        },
        {
          conversation_id: item.conversation_id,
          type: "text",
          body: corpoMensagem,
        },
      );

      const externalId = msg.external_id ?? msg.id ?? `sent-${randomUUID()}`;
      await registrarEnvioAceitoFilaB2B(pool, organizationId, item.id, externalId, requestId);

      // 6. Avança o lote e programa o próximo envio com jitter humano
      const { proximoEnvio } = await avancarCadenciaAposEnvio(client, organizationId, channelSessionId, batchState, agora);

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
        proximo_envio: proximoEnvio.toISOString(),
      });

      return { processed: true, queueItemId: item.id, status: "sent" };
    } else {
      await marcarStatusFilaB2B(pool, organizationId, item.id, "failed", requestId, {
        erro: "dados_de_envio_incompletos",
      });
      return {
        processed: true,
        queueItemId: item.id,
        status: "failed",
        reason: "dados_de_envio_incompletos",
      };
    }
  } catch (err) {
    if (item) {
      if (err instanceof OrgNaoOperanteError) {
        // Organização parada: a porta de saída lança ANTES de qualquer envio.
        // O item volta a 'pending' sem contar tentativa nem registrar 'failed',
        // para que possa ser enviado normalmente quando a organização for reativada.
        await pool.query(
          `UPDATE public.prospecting_queue_items
           SET status = 'pending', updated_at = now()
           WHERE id = $1 AND organization_id = $2`,
          [item.id, organizationId],
        ).catch(() => {});
        throw err;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      await marcarStatusFilaB2B(pool, organizationId, item.id, "failed", requestId, { erro: errMsg }).catch(() => {});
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

