/**
 * Circuito de saúde do número (F2-26; blueprint risco nº 1, achado 5.2). Tick
 * periódico que, por número/sessão, computa em janela móvel (knobs) o block rate e o
 * response rate e decide HOLD/UNHOLD de outbound — mitigação ATIVA do risco de ban.
 *
 * É um tick PRÓPRIO (runHealthLoop no main.ts), separado do watchdog (F2-14): a saúde
 * de entregabilidade é uma dimensão ORTOGONAL ao status-WORKING (um número WORKING
 * pode estar queimando). Reusa a primitiva de hold da F2-14 (enforceHolds, reason-
 * aware): o job fica retido sob QUALQUER hold e só é liberado quando NENHUM está
 * ativo — os dois nunca brigam pelo run_after. A fila RETÉM, nunca dropa (ban é
 * operação normal; segurar é não-destrutivo — o humano resolve).
 *
 * Fontes HONESTAS (só o que já é drenado/medido — nada inventado):
 *   - block rate = send_ledger.status='vetoed' (is_blocked, F2-06) / total de
 *     tentativas de outbound do número na janela. Atribuição ao número: exists em
 *     conversations (contact_id + channel_session_id) — o vínculo durável
 *     contato↔sessão no CRM, incluindo as conversas de GRUPO da mesma sessão
 *     (#2729: o envio do grupo queima o mesmo número, e o circuito é do número).
 *     É o sinal por-envio do "outbound que virou is_blocked"; contacts.is_blocked
 *     é o estado por-contato.
 *   - response rate = contatos (do número) contatados (send_ledger 'accepted') que
 *     responderam (evento ai_agent.dispatch_requested no event_log, F2-05) / contatados.
 *     ponytail: é um PROXY (janela grosseira; conversa iniciada por inbound infla o
 *     numerador) — por isso responseRateFloor nasce 0 (off, opt-in por número). Só
 *     vira circuito quando o operador o calibra com dado real; até lá é só observado.
 *
 * Estado (channel_session_health, 0012): health_hold_active + reason + held_at (base
 * do cool-down) + released_at (NULL = número novo, nunca liberado → nasce em hold).
 * Retomada: MANUAL (humano resolve o inbox_item → o próximo tick libera) ou
 * AUTOMÁTICA (cool-down decorrido E métricas recuperadas → libera e auto-resolve o
 * item). Número novo (born-held) só libera manualmente — a liberação inicial é ato
 * explícito de go-live (o gate F4-10 usa exatamente este mecanismo).
 */
import { setTimeout as sleep } from 'node:timers/promises';

import type pg from 'pg';

import { traduzir } from '@/lib/i18n/dicionario';
import { preencher } from '@/lib/i18n/idioma-do-aviso';
import { tagDeIdioma } from '@/lib/i18n/datas';
import { normalizarIdioma, type Idioma } from '@/lib/i18n/idiomas';
import { redeSocial } from '@/lib/channels/social/catalog';

import type { Logger } from '../obs/logger';
import { enforceHolds } from '../edge/crm/session-watchdog';
import {
  ehFreioPreventivo,
  HEALTH_DEFAULTS,
  type FreioPreventivoReason,
  type HealthKnobs,
} from './defaults';
import {
  decidirFreioPreventivo,
  mascararNumero,
  type DecisaoDoFreio,
  type SinaisDoNumero,
} from './freio-preventivo';

/** ref_kind do inbox_item de saúde — o discriminador do episódio (dedup) e o alvo (ref_id=session). */
export const HEALTH_HOLD_REF_KIND = 'number_health';

type HoldReason = 'go_live' | 'block_rate' | 'response_rate' | FreioPreventivoReason;

/** Mesma disciplina do normalizeError da fila: 1ª linha truncada — PII fora. */
function errMsg(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return (message.split('\n', 1)[0] ?? '').slice(0, 300);
}

/**
 * Valida o shape do jsonb de knobs (defesa em profundidade com o CHECK da 0012, que
 * só garante "é objeto"). Não-objeto → null (o load usa defaults + warn); objeto →
 * merge por campo sobre os defaults conservadores. Espelha spinning/store.ts.
 */
function parseHealthKnobs(value: unknown): HealthKnobs | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const o = value as Record<string, unknown>;
  const num = (v: unknown, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  return {
    windowMs: num(o.windowMs, HEALTH_DEFAULTS.windowMs),
    blockRateThreshold: num(o.blockRateThreshold, HEALTH_DEFAULTS.blockRateThreshold),
    blockRateMinSends: num(o.blockRateMinSends, HEALTH_DEFAULTS.blockRateMinSends),
    responseRateFloor: num(o.responseRateFloor, HEALTH_DEFAULTS.responseRateFloor),
    responseRateMinSends: num(o.responseRateMinSends, HEALTH_DEFAULTS.responseRateMinSends),
    cooldownMs: num(o.cooldownMs, HEALTH_DEFAULTS.cooldownMs),
    ackMatureMs: num(o.ackMatureMs, HEALTH_DEFAULTS.ackMatureMs),
    ackMinSends: num(o.ackMinSends, HEALTH_DEFAULTS.ackMinSends),
    ackMinUndelivered: num(o.ackMinUndelivered, HEALTH_DEFAULTS.ackMinUndelivered),
    ackUndeliveredRate: num(o.ackUndeliveredRate, HEALTH_DEFAULTS.ackUndeliveredRate),
    sendErrorMinSends: num(o.sendErrorMinSends, HEALTH_DEFAULTS.sendErrorMinSends),
    sendErrorMinErrors: num(o.sendErrorMinErrors, HEALTH_DEFAULTS.sendErrorMinErrors),
    sendErrorRate: num(o.sendErrorRate, HEALTH_DEFAULTS.sendErrorRate),
    sessionExits24h: num(o.sessionExits24h, HEALTH_DEFAULTS.sessionExits24h),
    sessionExitsWindow: num(o.sessionExitsWindow, HEALTH_DEFAULTS.sessionExitsWindow),
    proactiveBurstPerHour: num(o.proactiveBurstPerHour, HEALTH_DEFAULTS.proactiveBurstPerHour),
    newNumberAgeDays: num(o.newNumberAgeDays, HEALTH_DEFAULTS.newNumberAgeDays),
    newNumberDailySends: num(o.newNumberDailySends, HEALTH_DEFAULTS.newNumberDailySends),
    resumeWindowMs: num(o.resumeWindowMs, HEALTH_DEFAULTS.resumeWindowMs),
    resumeProactiveCap: num(o.resumeProactiveCap, HEALTH_DEFAULTS.resumeProactiveCap),
    resumeSpacingMs: num(o.resumeSpacingMs, HEALTH_DEFAULTS.resumeSpacingMs),
    ackMinConversations: num(o.ackMinConversations, HEALTH_DEFAULTS.ackMinConversations),
    abruptExits24h: num(o.abruptExits24h, HEALTH_DEFAULTS.abruptExits24h),
    transitions24hFlapping: num(o.transitions24hFlapping, HEALTH_DEFAULTS.transitions24hFlapping),
    proactiveConversationsCeiling24h: num(
      o.proactiveConversationsCeiling24h,
      HEALTH_DEFAULTS.proactiveConversationsCeiling24h,
    ),
    trialThrottleMaxMs: num(o.trialThrottleMaxMs, HEALTH_DEFAULTS.trialThrottleMaxMs),
    trialAgeDays: num(o.trialAgeDays, HEALTH_DEFAULTS.trialAgeDays),
    softSignalsToSlow: num(o.softSignalsToSlow, HEALTH_DEFAULTS.softSignalsToSlow),
  };
}

/** Knobs efetivos do número: `channel_knobs.health_knobs` sobre os defaults. */
export async function loadHealthKnobs(
  db: pg.Pool,
  tenantId: string,
  channelSessionId: string,
  logger?: Logger,
): Promise<HealthKnobs> {
  const { rows } = await db.query<{ health_knobs: unknown }>(
    `select health_knobs from channel_knobs where organization_id = $1 and channel_session_id = $2`,
    [tenantId, channelSessionId],
  );
  const raw = rows[0]?.health_knobs;
  if (raw === null || raw === undefined) return { ...HEALTH_DEFAULTS };
  const parsed = parseHealthKnobs(raw);
  if (!parsed) {
    logger?.warn('health_knobs inválido em channel_knobs — usando defaults conservadores', {
      tenantId,
      channelSessionId,
    });
    return { ...HEALTH_DEFAULTS };
  }
  return parsed;
}

interface SessionRates {
  totalSends: number;
  blockedSends: number;
  sentLeads: number;
  respondedLeads: number;
}

/**
 * Computa block/response rate do número na janela — só de fontes já drenadas/medidas.
 * Atribuição send_ledger→número: `exists` em conversations (contact_id +
 * channel_session_id) — send_ledger não guarda a sessão; a conversa do contato
 * naquele número é o vínculo durável. **Inclui as conversas de GRUPO da mesma
 * sessão (#2729)**: com a chave do grupo ligada a IA envia por ali, e um envio
 * que o circuito não vê é um bloqueio que ele não pausa antes de acontecer —
 * a conta passa a ser do NÚMERO, que é quem queima. Inbound via evento
 * ai_agent.dispatch_requested no event_log do CRM (payload.channel_session_id/
 * contact_id — as chaves que lib/waha/ingest.ts e o ingest de grupo emitem).
 *
 * @internal exportada para o invariante `saude-do-numero-conta-o-grupo`: a régua
 * é o SQL, então o teste tem de rodá-lo contra um Postgres de verdade — um dublê
 * de `query` provaria só que a função sabe chamar um dublê.
 */
export async function computeSessionRates(
  db: pg.Pool,
  tenantId: string,
  channelSessionId: string,
  windowMs: number,
): Promise<SessionRates> {
  const { rows } = await db.query<{
    total_sends: number;
    blocked_sends: number;
    sent_leads: number;
    responded_leads: number;
  }>(
    `with cut as (select now() - ($3 * interval '1 millisecond') as t)
     select
       (select count(*) from send_ledger sl
          where sl.organization_id = $1 and sl.created_at >= (select t from cut)
            and exists (
              select 1 from conversations c
              where c.organization_id = $1 and c.contact_id = sl.contact_id
                and c.channel_session_id = $2::uuid))::int as total_sends,
       (select count(*) from send_ledger sl
          where sl.organization_id = $1 and sl.status = 'vetoed'
            and sl.created_at >= (select t from cut)
            and exists (
              select 1 from conversations c
              where c.organization_id = $1 and c.contact_id = sl.contact_id
                and c.channel_session_id = $2::uuid))::int as blocked_sends,
       (select count(distinct sl.contact_id) from send_ledger sl
          where sl.organization_id = $1 and sl.status = 'accepted'
            and sl.created_at >= (select t from cut)
            and exists (
              select 1 from conversations c
              where c.organization_id = $1 and c.contact_id = sl.contact_id
                and c.channel_session_id = $2::uuid))::int as sent_leads,
       (select count(distinct sl.contact_id) from send_ledger sl
          where sl.organization_id = $1 and sl.status = 'accepted'
            and sl.created_at >= (select t from cut)
            and exists (
              select 1 from conversations c
              where c.organization_id = $1 and c.contact_id = sl.contact_id
                and c.channel_session_id = $2::uuid)
            and exists (
              select 1 from event_log e
              where e.organization_id = $1 and e.event_type = 'ai_agent.dispatch_requested'
                and e.payload->>'channel_session_id' = $2::text
                and (e.payload->>'contact_id')::uuid = sl.contact_id
                and e.created_at >= (select t from cut)))::int as responded_leads`,
    [tenantId, channelSessionId, windowMs],
  );
  const r = rows[0];
  return {
    totalSends: r?.total_sends ?? 0,
    blockedSends: r?.blocked_sends ?? 0,
    sentLeads: r?.sent_leads ?? 0,
    respondedLeads: r?.responded_leads ?? 0,
  };
}

/**
 * Sinais do freio preventivo do número — só fontes já gravadas: `messages`
 * (ack/status/sent_via do próprio número), `event_log` (saídas de WORKING) e
 * a idade do número (`channel_knobs.number_activated_at`, senão a criação da
 * sessão). Proativo aqui é a MESMA régua da porta de envio
 * (`ehEnvioProativo`): não-humano para quem não escreveu nas 24h anteriores.
 */
export async function computePreventiveSignals(
  db: pg.Pool,
  tenantId: string,
  channelSessionId: string,
  k: HealthKnobs,
): Promise<SinaisDoNumero> {
  const { rows } = await db.query<{
    mature_sends: number;
    undelivered: number;
    attempts: number;
    send_errors: number;
    exits_window: number;
    exits_24h: number;
    proactive_1h: number;
    sends_24h: number;
    age_days: number;
    duplicate_working: number;
    undelivered_conversations: number;
    abrupt_exits_24h: number;
    transitions_24h: number;
    proactive_conversations_24h: number;
    throttle_ms: number | null;
  }>(
    `with janela as (select now() - ($3 * interval '1 millisecond') as t),
          maduro as (select now() - ($4 * interval '1 millisecond') as t)
     select
       (select count(*) from messages m
          where m.organization_id = $1 and m.channel_session_id = $2::uuid
            and m.direction = 'outbound'
            and m.created_at >= (select t from janela)
            and m.created_at < (select t from maduro))::int as mature_sends,
       (select count(*) from messages m
          where m.organization_id = $1 and m.channel_session_id = $2::uuid
            and m.direction = 'outbound'
            and m.created_at >= (select t from janela)
            and m.created_at < (select t from maduro)
            and coalesce(m.ack, 0) <= 0 and m.status <> 'failed')::int as undelivered,
       (select count(*) from messages m
          where m.organization_id = $1 and m.channel_session_id = $2::uuid
            and m.direction = 'outbound'
            and m.created_at >= (select t from janela))::int as attempts,
       (select count(*) from messages m
          where m.organization_id = $1 and m.channel_session_id = $2::uuid
            and m.direction = 'outbound'
            and m.created_at >= (select t from janela)
            and (m.status = 'failed' or coalesce(m.ack, 0) < 0))::int as send_errors,
       (select count(*) from event_log e
          where e.organization_id = $1
            and e.event_type = 'channel_session.status_changed'
            and e.payload->>'channel_session_id' = $2::text
            and e.payload->>'from_status' = 'WORKING'
            and e.payload->>'to_status' in ('FAILED', 'SCAN_QR_CODE', 'STOPPED')
            and e.created_at >= (select t from janela))::int as exits_window,
       (select count(*) from event_log e
          where e.organization_id = $1
            and e.event_type = 'channel_session.status_changed'
            and e.payload->>'channel_session_id' = $2::text
            and e.payload->>'from_status' = 'WORKING'
            and e.payload->>'to_status' in ('FAILED', 'SCAN_QR_CODE', 'STOPPED')
            and e.created_at >= now() - interval '24 hours')::int as exits_24h,
       (select count(*) from messages m
          left join conversations c on c.id = m.conversation_id
          where m.organization_id = $1 and m.channel_session_id = $2::uuid
            and m.direction = 'outbound'
            and m.created_at >= now() - interval '1 hour'
            and m.sent_via in ('ai', 'automation', 'system')
            and (c.last_inbound_at is null
                 or c.last_inbound_at < m.created_at - interval '24 hours'))::int as proactive_1h,
       (select count(*) from messages m
          where m.organization_id = $1 and m.channel_session_id = $2::uuid
            and m.direction = 'outbound'
            and m.created_at >= now() - interval '24 hours')::int as sends_24h,
       coalesce(
         (select extract(epoch from now() - coalesce(kn.number_activated_at, s.created_at)) / 86400
            from channel_sessions s
            left join channel_knobs kn
              on kn.organization_id = s.organization_id and kn.channel_session_id = s.id
            where s.organization_id = $1 and s.id = $2::uuid),
         0)::float as age_days,
       (select count(*) from channel_sessions outra
          where outra.id <> $2::uuid and outra.provider = 'waha'
            and outra.status = 'WORKING'
            and regexp_replace(coalesce(outra.phone_number, ''), '[^0-9]', '', 'g') =
                (select regexp_replace(coalesce(s2.phone_number, ''), '[^0-9]', '', 'g')
                   from channel_sessions s2 where s2.id = $2::uuid)
            and coalesce(outra.phone_number, '') <> ''
            and exists (select 1 from channel_sessions eu
                         where eu.id = $2::uuid and eu.status = 'WORKING'))::int as duplicate_working,
       (select count(distinct m.conversation_id) from messages m
          where m.organization_id = $1 and m.channel_session_id = $2::uuid
            and m.direction = 'outbound'
            and m.created_at >= (select t from janela)
            and m.created_at < (select t from maduro)
            and coalesce(m.ack, 0) <= 0 and m.status <> 'failed')::int as undelivered_conversations,
       (select count(*) from event_log e
          where e.organization_id = $1
            and e.event_type = 'channel_session.status_changed'
            and e.payload->>'channel_session_id' = $2::text
            and e.payload->>'from_status' = 'WORKING'
            and e.payload->>'to_status' in ('FAILED', 'SCAN_QR_CODE')
            and e.created_at >= now() - interval '24 hours')::int as abrupt_exits_24h,
       (select count(*) from event_log e
          where e.organization_id = $1
            and e.event_type = 'channel_session.status_changed'
            and e.payload->>'channel_session_id' = $2::text
            and e.created_at >= now() - interval '24 hours')::int as transitions_24h,
       (select count(distinct m.conversation_id) from messages m
          left join conversations c on c.id = m.conversation_id
          where m.organization_id = $1 and m.channel_session_id = $2::uuid
            and m.direction = 'outbound'
            and m.created_at >= now() - interval '24 hours'
            and m.sent_via in ('ai', 'automation', 'system')
            and (c.last_inbound_at is null
                 or c.last_inbound_at < m.created_at - interval '24 hours'))::int as proactive_conversations_24h,
       (select kn.throttle_ms from channel_knobs kn
          where kn.organization_id = $1 and kn.channel_session_id = $2::uuid) as throttle_ms`,
    [tenantId, channelSessionId, k.windowMs, k.ackMatureMs],
  );
  const r = rows[0];
  return {
    matureSends: r?.mature_sends ?? 0,
    undelivered: r?.undelivered ?? 0,
    attempts: r?.attempts ?? 0,
    sendErrors: r?.send_errors ?? 0,
    sessionExitsWindow: r?.exits_window ?? 0,
    sessionExits24h: r?.exits_24h ?? 0,
    proactiveLastHour: r?.proactive_1h ?? 0,
    sends24h: r?.sends_24h ?? 0,
    ageDays: r?.age_days ?? 0,
    duplicateWorkingSessions: r?.duplicate_working ?? 0,
    undeliveredConversations: r?.undelivered_conversations ?? 0,
    abruptExits24h: r?.abrupt_exits_24h ?? 0,
    transitions24h: r?.transitions_24h ?? 0,
    proactiveConversations24h: r?.proactive_conversations_24h ?? 0,
    throttleMs: r?.throttle_ms ?? null,
  };
}

/** Percentual legível para o diagnóstico (fora de qualquer linha com literal de saúde). */
function pct(fraction: number): string {
  return `${(fraction * 100).toFixed(0)}%`;
}

/**
 * O item que a trava de número novo abre na Central. É o ÚNICO sinal na tela de
 * que os retornos automáticos do número pararam, e por isso nasce `warn`, não
 * `info` (doc 109): no nível informação ele era o mais fácil de ignorar, e o
 * texto antigo não dizia que nada saía. Traduzido pelo idioma da organização
 * (título e corpo saem do banco como foram gravados, nunca por `t()` na tela).
 */
export const TITULO_DO_GO_LIVE = 'Número novo aguardando liberação (go-live)';
// Uma linha só, sem `+`: a catraca do espanhol só resolve const de topo literal.
export const CORPO_DO_GO_LIVE =
  'Os retornos automáticos deste número estão parados até você liberar. Eles esperam na fila, nada é perdido, e voltam espaçados ao longo das horas seguintes. Responder quem te escreveu continua funcionando normalmente. Marque este item como resolvido quando o número estiver pronto para disparar.';

// A mesma trava numa conexão de REDE SOCIAL (A3, parte 2): não é "número" nem tem telefone, e
// "Número novo" na Central de quem conectou o Instagram dizia o contrário do que está acontecendo.
// Duas consts de topo, uma linha cada, pelo mesmo motivo das de cima.
export const TITULO_DO_GO_LIVE_DA_REDE = 'Conexão nova do {rede} aguardando liberação (go-live)';
export const CORPO_DO_GO_LIVE_DA_REDE =
  'Os retornos automáticos desta conexão do {rede} estão parados até você liberar. Eles esperam na fila, nada é perdido, e voltam espaçados ao longo das horas seguintes. Responder quem te escreveu continua funcionando normalmente. Marque este item como resolvido quando a conexão estiver pronta para disparar.';

/**
 * O texto do item de número novo. `rede` é a plataforma da sessão quando ela é uma conexão de
 * rede social (`metadata.social_platform`); com ela, o nome da rede vem do catálogo
 * (`SOCIAL_NETWORKS`) e o texto fala de CONEXÃO. Sem rede, ou com uma que o catálogo não conhece,
 * é o texto de sempre: o número de WhatsApp não muda nem uma vírgula.
 */
export function textoDoGoLive(idioma: Idioma, rede?: string | null): { title: string; body: string } {
  const conhecida = rede ? redeSocial(rede) : undefined;
  if (conhecida) {
    return {
      title: preencher(traduzir(TITULO_DO_GO_LIVE_DA_REDE, idioma), { rede: conhecida.label }),
      body: preencher(traduzir(CORPO_DO_GO_LIVE_DA_REDE, idioma), { rede: conhecida.label }),
    };
  }
  return { title: traduzir(TITULO_DO_GO_LIVE, idioma), body: traduzir(CORPO_DO_GO_LIVE, idioma) };
}

/**
 * A plataforma da sessão (`metadata.social_platform`), ou `null` para quem não é rede social
 * (o número de WhatsApp, sem a chave) e para a sessão que não existe.
 * Roda no client e na transação do tick: um erro aqui aborta a transação (Postgres 25P02),
 * então capturá-lo não deixaria o item ser gravado. Ele propaga como o de `idiomaDaOrg`; o
 * tick é desfeito e o seguinte tenta de novo.
 */
export async function redeDaSessaoDoGoLive(
  db: Pick<pg.PoolClient, 'query'>,
  organizationId: string,
  channelSessionId: string,
): Promise<string | null> {
  const { rows } = await db.query<{ rede: string | null }>(
    `select metadata->>'social_platform' as rede
       from channel_sessions where organization_id = $1 and id = $2`,
    [organizationId, channelSessionId],
  );
  return rows[0]?.rede ?? null;
}

/**
 * Texto do diagnóstico do inbox_item de saúde degradada, no idioma da
 * organização (a Central mostra o texto como foi gravado; `pt-BR` é o de
 * antes). SÓ taxas/contagens — PII jamais.
 */
const MOTIVO_DO_FREIO: Record<FreioPreventivoReason, string> = {
  numero_duplicado: 'o mesmo número está conectado em duas sessões ao mesmo tempo',
  risco_combinado: 'vários sinais de risco apareceram juntos no mesmo dia',
  ack_sem_entrega: 'mensagens enviadas sem confirmação de entrega se repetiram',
  erro_envio: 'erros de envio se repetiram',
  sessao_instavel: 'a sessão caiu e voltou várias vezes',
  rajada_proativa: 'houve rajada de mensagens proativas',
  numero_novo_volume: 'número novo mandou volume de número antigo',
};

/**
 * Corpo do alerta do freio preventivo: número MASCARADO (4 últimos dígitos),
 * motivo em palavras simples, o que pausou, o que segue e quando retoma —
 * gradual, nunca em rajada. Sem conteúdo de conversa, sem telefone inteiro.
 */
function corpoDoFreio(
  decisao: DecisaoDoFreio,
  phoneNumber: string | null,
  k: HealthKnobs,
  idioma: Idioma = 'pt-BR',
): string {
  const retomada = new Date(Date.now() + k.cooldownMs);
  const quando = new Intl.DateTimeFormat(tagDeIdioma(idioma), {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'America/Sao_Paulo',
  }).format(retomada);
  return preencher(
    traduzir(
      'Freio preventivo no número {numero}: {motivo}. As mensagens proativas (abordagem, follow-up, guia e oferta) estão pausadas para proteger o número de bloqueio. Responder quem escreveu continua funcionando. Retomada prevista a partir de {resume_at}, gradual e espaçada, se o sinal limpar — ou resolva este item para retomar antes, também gradual.',
      idioma,
    ),
    {
      numero: mascararNumero(phoneNumber),
      motivo: traduzir(MOTIVO_DO_FREIO[decisao.reason], idioma),
      resume_at: quando,
    },
  );
}

function diagnosisBody(
  reason: Exclude<HoldReason, 'go_live' | FreioPreventivoReason>,
  rates: SessionRates,
  k: HealthKnobs,
  idioma: Idioma = 'pt-BR',
): string {
  if (reason === 'block_rate') {
    const rate = rates.totalSends > 0 ? rates.blockedSends / rates.totalSends : 0;
    return preencher(
      traduzir(
        'Bloqueios em {taxa} dos {envios} últimos envios do número (limiar {limiar}). Outbound em espera automática — a fila retém, nada é perdido. Verifique o número (possível queima do WhatsApp) e resolva este item para retomar.',
        idioma,
      ),
      { taxa: pct(rate), envios: rates.totalSends, limiar: pct(k.blockRateThreshold) },
    );
  }
  const rate = rates.sentLeads > 0 ? rates.respondedLeads / rates.sentLeads : 0;
  return preencher(
    traduzir(
      'Taxa de resposta em {taxa} ({responderam} de {contatados} leads contatados responderam; piso {piso}). Outbound em espera automática — a fila retém. Verifique a abordagem/o número e resolva este item para retomar.',
      idioma,
    ),
    { taxa: pct(rate), responderam: rates.respondedLeads, contatados: rates.sentLeads, piso: pct(k.responseRateFloor) },
  );
}

export interface HealthTickResult {
  /** sessões avaliadas neste tick */
  evaluated: number;
  /** sessões que ENTRARAM em health-hold neste tick */
  held: number;
  /** sessões que SAÍRAM de health-hold neste tick (manual ou cool-down) */
  released: number;
  /** agent_inbox_items(number_health) inseridos (dedup por episódio) */
  alerts: number;
  /** jobs de envio retidos pelo enforce deste tick (F2-14, reason-aware) */
  jobsHeld: number;
  /** jobs de envio liberados pelo enforce deste tick */
  jobsReleased: number;
}

interface HealthRow {
  health_hold_active: boolean;
  health_hold_reason: string | null;
  health_released_at: Date | null;
  cooldown_elapsed: boolean;
  has_open_item: boolean;
}

/**
 * Decide e aplica a transição de UMA sessão sob lock (FOR UPDATE) — dois ticks
 * concorrentes serializam na row do espelho, então nunca duplicam item nem hold.
 * Devolve o delta {held, released, alerts} desta sessão.
 */
async function evaluateSession(
  harness: pg.Pool,
  tenantId: string,
  channelSessionId: string,
  rates: SessionRates,
  k: HealthKnobs,
  freio: DecisaoDoFreio | null = null,
  phoneNumber: string | null = null,
): Promise<{ held: number; released: number; alerts: number }> {
  const delta = { held: 0, released: 0, alerts: 0 };
  const client = await harness.connect();
  // #2624 — mesma marcação do #2621: o finally só libera COM erro quem falhou
  // dentro da transação (release(err) → _remove no pg-pool, cliente descartado).
  let erroNaTransacao: Error | undefined;
  try {
    await client.query('begin');
    const { rows } = await client.query<HealthRow>(
      `select
         h.health_hold_active,
         h.health_hold_reason,
         h.health_released_at,
         (h.health_held_at is not null and now() - h.health_held_at >= ($3 * interval '1 millisecond'))
           as cooldown_elapsed,
         exists (
           select 1 from agent_inbox_items i
           where i.organization_id = h.organization_id and i.ref_kind = $4 and i.ref_id = h.channel_session_id
             and i.status = 'open'
         ) as has_open_item
       from channel_session_health h
       where h.organization_id = $1 and h.channel_session_id = $2
       for update`,
      [tenantId, channelSessionId, k.cooldownMs, HEALTH_HOLD_REF_KIND],
    );
    const row = rows[0];
    if (row === undefined) {
      // sessão sumiu entre o list e o lock — nada a fazer
      await client.query('rollback');
      return delta;
    }

    const blockUnhealthy =
      rates.totalSends >= k.blockRateMinSends &&
      rates.totalSends > 0 &&
      rates.blockedSends / rates.totalSends >= k.blockRateThreshold;
    const responseUnhealthy =
      k.responseRateFloor > 0 &&
      rates.sentLeads >= k.responseRateMinSends &&
      rates.respondedLeads / rates.sentLeads < k.responseRateFloor;
    const unhealthy = blockUnhealthy || responseUnhealthy || freio !== null;
    // Block/response primeiro: são o sinal já confirmado e retêm tudo. O
    // freio preventivo é o sinal de risco e pausa só o proativo.
    const degradeReason: HoldReason = blockUnhealthy
      ? 'block_rate'
      : responseUnhealthy
        ? 'response_rate'
        : (freio?.reason ?? 'block_rate');

    const idiomaDaOrg = async (): Promise<Idioma> => {
      const org = await client.query<{ locale: string | null }>(
        'select locale from organizations where id = $1',
        [tenantId],
      );
      return normalizarIdioma(org.rows[0]?.locale ?? null);
    };

    const engageHold = async (reason: HoldReason): Promise<void> => {
      await client.query(
        `update channel_session_health
         set health_hold_active = true, health_hold_reason = $3, health_held_at = now(), updated_at = now()
         where organization_id = $1 and channel_session_id = $2`,
        [tenantId, channelSessionId, reason],
      );
      delta.held = 1;
      const idioma = await idiomaDaOrg();
      const item =
        reason === 'go_live'
          ? textoDoGoLive(idioma, await redeDaSessaoDoGoLive(client, tenantId, channelSessionId))
          : ehFreioPreventivo(reason) && freio
            ? {
                title: traduzir(
                  'Freio preventivo do WhatsApp — proativo pausado para proteger o número',
                  idioma,
                ),
                body: corpoDoFreio(freio, phoneNumber, k, idioma),
              }
            : {
                title: traduzir('Saúde do número degradada — outbound em espera automática', idioma),
                body: diagnosisBody(
                  reason as Exclude<HoldReason, 'go_live' | FreioPreventivoReason>,
                  rates,
                  k,
                  idioma,
                ),
              };
      // inbox item 1× por episódio: só cria se não há item aberto do número (dedup).
      const ins = await client.query(
        `insert into agent_inbox_items (organization_id, kind, severity, title, body, ref_kind, ref_id)
         select $1, 'other', $2, $3, $4, $5, $6
         where not exists (
           select 1 from agent_inbox_items
           where organization_id = $1 and ref_kind = $5 and ref_id = $6 and status = 'open'
         )`,
        [
          tenantId,
          'warn',
          item.title,
          item.body,
          HEALTH_HOLD_REF_KIND,
          channelSessionId,
        ],
      );
      delta.alerts = ins.rowCount ?? 0;
    };

    const clearHold = async (): Promise<void> => {
      // Carimba a liberação e MANTÉM o reason: é dele + do carimbo que a
      // porta de envio deriva a janela de retomada gradual do freio
      // preventivo (teto menor, espaçamento maior). Quem segura é o
      // booleano; o reason parado não segura nada.
      await client.query(
        `update channel_session_health
         set health_hold_active = false, health_released_at = now(), updated_at = now()
         where organization_id = $1 and channel_session_id = $2`,
        [tenantId, channelSessionId],
      );
      delta.released = 1;
    };

    if (row.health_released_at === null && freio && row.health_hold_active && row.health_hold_reason === 'go_live') {
      // Número em hold de go-live que MESMO ASSIM está mandando proativo (a
      // fila de abordagem e o suporte não passavam pelo hold — medido em
      // 28/dez/2026) e agora mostra sinal de risco: o reason sobe para o
      // freio, que a porta de envio barra de verdade. Sem isto o freio
      // nasceria cego justamente nos números que mais mandam sem liberação.
      await client.query(
        `update channel_session_health
         set health_hold_reason = $3, health_held_at = now(), updated_at = now()
         where organization_id = $1 and channel_session_id = $2`,
        [tenantId, channelSessionId, freio.reason],
      );
      const idioma = await idiomaDaOrg();
      await client.query(
        `update agent_inbox_items set severity = 'warn', title = $3, body = $4
         where organization_id = $1 and ref_kind = $5 and ref_id = $2 and status = 'open'`,
        [
          tenantId,
          channelSessionId,
          traduzir('Freio preventivo do WhatsApp — proativo pausado para proteger o número', idioma),
          corpoDoFreio(freio, phoneNumber, k, idioma),
          HEALTH_HOLD_REF_KIND,
        ],
      );
      delta.alerts = 1;
    } else if (
      row.health_released_at === null &&
      ehFreioPreventivo(row.health_hold_reason) &&
      row.health_hold_active &&
      row.has_open_item &&
      row.cooldown_elapsed &&
      !unhealthy
    ) {
      // Freio sobre go-live, sinal limpo e cool-down vencido: mesma retomada
      // automática do circuito — gradual pela porta de envio.
      await clearHold();
      await client.query(
        `update agent_inbox_items set status = 'resolved'
         where organization_id = $1 and ref_kind = $2 and ref_id = $3 and status = 'open'`,
        [tenantId, HEALTH_HOLD_REF_KIND, channelSessionId],
      );
    } else if (row.health_released_at === null) {
      // Número novo (fail-safe): nasce em hold com razão go_live; libera SÓ por ato
      // explícito (humano resolve o item = liberação inicial de go-live).
      if (!row.health_hold_active) {
        await engageHold('go_live');
      } else if (!row.has_open_item) {
        // Resolver o item é o ato humano de liberação. Se o reason era do
        // freio, ele fica gravado para a retomada ser gradual, não rajada.
        await client.query(
          `update channel_session_health
           set health_released_at = now(), health_hold_active = false,
               health_hold_reason = case when health_hold_reason = 'go_live' then null else health_hold_reason end,
               updated_at = now()
           where organization_id = $1 and channel_session_id = $2`,
          [tenantId, channelSessionId],
        );
        delta.released = 1;
      } else {
        // Item aberto antes de o aviso subir para `warn`: reescrito UMA vez com o
        // texto de hoje — quem atualiza com número ainda em aquecimento precisa
        // ver que os retornos pararam. Depois disso o filtro `severity = 'info'`
        // não casa mais nada.
        const item = textoDoGoLive(
          await idiomaDaOrg(),
          await redeDaSessaoDoGoLive(client, tenantId, channelSessionId),
        );
        await client.query(
          `update agent_inbox_items set severity = 'warn', title = $3, body = $4
           where organization_id = $1 and ref_kind = $5 and ref_id = $2 and status = 'open' and severity = 'info'`,
          [tenantId, channelSessionId, item.title, item.body, HEALTH_HOLD_REF_KIND],
        );
      }
    } else if (row.health_hold_active) {
      // Já liberado alguma vez → circuito de degradação. Retomada:
      if (!row.has_open_item) {
        // manual: humano resolveu o item.
        await clearHold();
      } else if (row.cooldown_elapsed && !unhealthy) {
        // automática: cool-down decorrido E recuperado → libera e auto-resolve o episódio.
        await clearHold();
        await client.query(
          `update agent_inbox_items set status = 'resolved'
           where organization_id = $1 and ref_kind = $2 and ref_id = $3 and status = 'open'`,
          [tenantId, HEALTH_HOLD_REF_KIND, channelSessionId],
        );
      }
    } else if (unhealthy) {
      await engageHold(degradeReason);
    }

    await client.query('commit');
    return delta;
  } catch (err) {
    // #2624 — marcado ANTES do rollback: se o rollback estourar e virar
    // AggregateError, o cliente ainda sai COM erro e o pg-pool o descarta.
    erroNaTransacao = err instanceof Error ? err : new Error(String(err));
    try {
      await client.query('rollback');
    } catch (rollbackErr) {
      throw new AggregateError([err, rollbackErr], 'rollback falhou na avaliação de saúde do número');
    }
    throw err;
  } finally {
    client.release(erroNaTransacao);
  }
}

/**
 * Um tick do circuito: para cada número do espelho, computa taxas → decide hold/unhold
 * (sob lock) → enforce dos holds (reason-aware, uma vez no fim). Idempotente; um tick
 * perdido é recuperado no seguinte. Erro numa sessão não derruba as demais.
 * ponytail: laço por sessão (N minúsculo no MVP: 1 número piloto); se um tenant tiver
 * muitos números, o upgrade é uma agregação set-based — não antes de precisar.
 */
export async function channelHealthTick(harness: pg.Pool, log?: Logger): Promise<HealthTickResult> {
  const result: HealthTickResult = {
    evaluated: 0,
    held: 0,
    released: 0,
    alerts: 0,
    jobsHeld: 0,
    jobsReleased: 0,
  };
  // TODA sessão WAHA entra, tenha linha de saúde ou não: sessão sem linha
  // escapava do circuito inteiro (medido em 28/dez/2026: 3 números WORKING
  // fora). A linha nasce aqui — número com mais de 1 dia nasce liberado (não
  // é go-live retroativo), número novo nasce em hold de go-live, como manda
  // o fail-safe. Sessão de rede social segue entrando pela linha existente.
  await harness.query(
    `insert into channel_session_health (organization_id, channel_session_id, status, health_released_at)
     select s.organization_id, s.id, s.status,
            case when s.created_at < now() - interval '1 day' then now() else null end
       from channel_sessions s
      where s.provider = 'waha' and (s.archived_at is null or s.status = 'WORKING')
     on conflict (organization_id, channel_session_id) do nothing`,
  );
  const { rows: sessions } = await harness.query<{
    organization_id: string;
    channel_session_id: string;
    phone_number: string | null;
    provider: string | null;
  }>(
    `select h.organization_id, h.channel_session_id, s.phone_number, s.provider
       from channel_session_health h
       left join channel_sessions s
         on s.organization_id = h.organization_id and s.id = h.channel_session_id
      where s.id is null or s.archived_at is null or s.status = 'WORKING'`,
  );
  for (const s of sessions) {
    try {
      const k = await loadHealthKnobs(harness, s.organization_id, s.channel_session_id, log);
      const rates = await computeSessionRates(
        harness,
        s.organization_id,
        s.channel_session_id,
        k.windowMs,
      );
      // Freio preventivo só onde há risco de ban (WAHA). Provider desconhecido
      // falha fechado, como no ritmo por token.
      const freio =
        s.provider === null || s.provider === 'waha'
          ? decidirFreioPreventivo(
              await computePreventiveSignals(harness, s.organization_id, s.channel_session_id, k),
              k,
            )
          : null;
      const delta = await evaluateSession(
        harness,
        s.organization_id,
        s.channel_session_id,
        rates,
        k,
        freio,
        s.phone_number,
      );
      result.evaluated += 1;
      result.held += delta.held;
      result.released += delta.released;
      result.alerts += delta.alerts;
    } catch (err) {
      log?.error('health: avaliação de sessão falhou — segue as demais', {
        channel_session_id: s.channel_session_id,
        error: errMsg(err),
      });
    }
  }
  const jobs = await enforceHolds(harness);
  result.jobsHeld = jobs.held;
  result.jobsReleased = jobs.released;
  return result;
}

export interface HealthLoopConfig {
  /** ritmo do ticker — knob NUMBER_HEALTH_INTERVAL_MS */
  intervalMs: number;
}

/**
 * Loop de produção (main.ts) — roda contra o Postgres do harness (não precisa do CRM;
 * só lê o que já foi drenado/medido). Tick falhado loga e espera o próximo.
 */
export async function runHealthLoop(
  harness: pg.Pool,
  cfg: HealthLoopConfig,
  log: Logger,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    try {
      const tick = await channelHealthTick(harness, log);
      const activity = tick.held + tick.released + tick.alerts + tick.jobsHeld + tick.jobsReleased;
      if (activity > 0) log.info('health: tick processado', { ...tick });
    } catch (err) {
      log.error('health: tick falhou — tenta no próximo intervalo', { error: errMsg(err) });
    }
    try {
      await sleep(cfg.intervalMs, undefined, { signal });
    } catch {
      break; // abort durante o sleep = shutdown
    }
  }
}
