/**
 * O RESÍDUO DO SILÊNCIO — a conversa que ninguém acordou quando o silêncio venceu.
 *
 * ─── O defeito ───────────────────────────────────────────────────────────────
 *
 * Humano falando manual silencia o robô por um tempo (`bot_silenced_until`).
 * O inbound que chega nesse tempo emite `ai_agent.dispatch_requested` e o
 * drain o consome. Desde a PR #71 o drain ADIA esse evento até o silêncio
 * vencer — mas evento consumido ANTES desse conserto (ou por qualquer caminho
 * que o marque `done`/`dead` sem turno) não volta: o silêncio vence, ninguém
 * emite nada, e o cliente só é respondido se mandar outra mensagem. Medido em
 * produção (15/dez): inbound às 14:32 durante silêncio até 15:06, evento
 * `done`, nenhum turno, nenhuma resposta.
 *
 * ─── O conserto ──────────────────────────────────────────────────────────────
 *
 * Uma varredura periódica (chamada pelo tick do drain, no máximo uma vez por
 * minuto por processo) procura o resíduo e emite UM novo
 * `ai_agent.dispatch_requested` para a última inbound — o mesmo payload que o
 * `pedirDespachoDoAgente` (`lib/channels/pos-entrada.ts`) emite na entrada, via
 * insert direto equivalente ao `emit_event` (que é um insert + `emitted_at`).
 * Daí em diante é o caminho normal: o drain revalida org, canal, grupo,
 * elegibilidade, já-respondida e rajada antes de enfileirar o turno. A
 * varredura NÃO decide responder — ela só devolve o evento que se perdeu.
 *
 * ─── As guardas (todas na MESMA instrução, nenhuma leitura-depois-escrita) ──
 *
 *   - conversa não-grupo, aberta (`open`/`pending`/`claimed`/`ai_handling`;
 *     `resolved`/`closed`/`archived` ficam de fora — conversa encerrada não
 *     acorda sozinha);
 *   - silêncio FINITO já vencido (`infinity` é pausa/handoff sem prazo: nunca
 *     acorda) e vencido há no máximo 24h — além disso é backlog velho, e
 *     responder conversa de dias atrás é pior que o silêncio (mesma família do
 *     anti-backlog do drain). 24h cobre o fim de semana de um deploy parado
 *     sem transformar a varredura em reabertura de arquivo morto;
 *   - última inbound (reação não conta — ela não tem turno próprio, #2797)
 *     com no máximo 48h e chegada até o fim do silêncio (+2min de folga de
 *     relógio entre app e banco): inbound DEPOIS do silêncio tem o próprio
 *     dispatch pelo caminho normal, e acordá-la aqui duplicaria a entrada.
 *     48h > 24h porque o silêncio pode ser longo: a mensagem pode ter chegado
 *     um dia antes de ele vencer e ainda ser conversa viva;
 *   - última inbound não é encerramento/recusa ("Agradecemos o contato"):
 *     quem encerrou não recebe insistência depois do silêncio (vigia 11:27);
 *   - sem resposta posterior, pela MESMA régua do já-respondida do drain:
 *     outbound não-`failed` sem `idempotency_key` (envio da fila —
 *     abordagem/follow-up — não é resposta ao inbound);
 *   - sem dispatch `pending`/`processing` para a inbound/conversa (o evento
 *     adiado pela PR #71 já vai acordar sozinho — emitir outro duplicaria);
 *   - sem job `inbound_turn` `pending`/`running` da conversa (o turno já
 *     existe; a rajada do drain coalesceria, mas nem o evento precisa nascer);
 *   - UM despertar por episódio de silêncio: se já existe dispatch para esta
 *     inbound criado DEPOIS de o silêncio vencer, esta conversa já foi
 *     acordada (por esta varredura ou pela entrada normal) — sem isto, um
 *     turno que rodou e não enviou nada (cedeu ao follow-up, sem agente,
 *     menu) faria a varredura reemitir a cada minuto até a janela fechar;
 *   - organização operante e fora do modo `external`, canal não desativado,
 *     contato sem `force_human` e sem opt-out, sem dono humano (salvo o modo
 *     "IA com o dono") — as mesmas travas que o drain/elegibilidade leriam,
 *     antecipadas para não gastar o único despertar num evento que nasceria
 *     morto e bloquearia o despertar seguinte pela guarda acima.
 *
 * Lote pequeno por varredura (5, silêncio vencido há mais tempo primeiro — é
 * quem está mais perto de sair da janela de 24h): resíduo é exceção, não
 * fila; um backlog grande drena em minutos sem virar rajada de turnos.
 *
 * Concorrência: advisory lock transacional (`pg_try_advisory_xact_lock`) —
 * dois workers varrendo ao mesmo tempo, um emite e o outro pula a rodada.
 * Sem ele, dois inserts simultâneos leriam "sem dispatch pendente" um do
 * outro ainda não commitado e duplicariam o despertar.
 *
 * Falha da varredura NUNCA derruba o drain: vira `warn` e a próxima rodada
 * tenta de novo. Genérico para toda organização — nenhuma exceção por tenant.
 */
import type pg from 'pg';

import type { Logger } from '../../obs/logger';
import { STATUS_OPERANTE } from '@/lib/organizacao/operante';
import {
  PADRAO_SQL_CONFIRMACAO_AUTOMATICA_RECADO,
  PADRAO_SQL_ENCERRAMENTO_OU_RECUSA,
} from '@/lib/prospecting/encerramento';

/** Silêncio vencido há mais que isto é backlog velho — não acorda. */
export const JANELA_DO_SILENCIO_VENCIDO_MS = 24 * 60 * 60 * 1000;
/** Inbound mais velha que isto é conversa morta — não acorda. */
export const JANELA_DA_INBOUND_MS = 48 * 60 * 60 * 1000;
/** Despertares por varredura — resíduo drena em minutos, sem rajada. */
export const LOTE_DO_RESIDUO = 5;
/** No máximo uma varredura por minuto por processo (o tick do drain é mais rápido). */
export const INTERVALO_DA_VARREDURA_MS = 60_000;

// Vizinho do lock do claim da fila (727258) e do migrate (727257).
const LOCK_DA_VARREDURA = 727259;

interface LinhaDoDespertar {
  id: string;
  organization_id: string;
  conversation_id: string;
  inbound_message_id: string;
}

const SQL_DO_DESPERTAR = `
  with candidatas as (
    select c.organization_id, c.id as conversation_id, c.contact_id,
           c.channel_session_id, c.bot_silenced_until, ultima.id as inbound_id
      from conversations c
      join organizations o on o.id = c.organization_id
      join contacts ct
        on ct.id = c.contact_id and ct.organization_id = c.organization_id
      join channel_sessions cs
        on cs.id = c.channel_session_id and cs.organization_id = c.organization_id
      join lateral (
        select m.id, m.created_at, m.body
          from messages m
         where m.organization_id = c.organization_id
           and m.conversation_id = c.id
           and m.direction = 'inbound'
           and m.type <> 'reaction'
         order by coalesce(m.sent_at, m.created_at) desc, m.created_at desc, m.id desc
         limit 1
      ) ultima on true
     where c.is_group = false
       and c.status in ('open', 'pending', 'claimed', 'ai_handling')
       -- Silêncio finito, já vencido, vencido há no máximo 24h. 'infinity'
       -- (pausa/handoff sem prazo) nunca satisfaz "<= agora".
       and c.bot_silenced_until is not null
       and c.bot_silenced_until < 'infinity'::timestamptz
       and c.bot_silenced_until <= $1::timestamptz
       and c.bot_silenced_until > $1::timestamptz - make_interval(secs => $2 / 1000.0)
       -- A inbound chegou durante (ou antes d)o silêncio e ainda é conversa
       -- viva (48h). Inbound depois do silêncio tem dispatch próprio.
       and ultima.created_at >= $1::timestamptz - make_interval(secs => $3 / 1000.0)
       and ultima.created_at <= c.bot_silenced_until + interval '2 minutes'
       -- Encerramento/recusa não acorda (vigia 11:27): "Agradecemos o
       -- contato" durante o silêncio virou "fico no aguardo" 1h depois.
       -- Despertar é só para lead sem resposta que espera resposta.
       and coalesce(ultima.body, '') !~* $6
       -- Confirmação automática de recado também não acorda (vigia
       -- 12:27): é o robô confirmando, silêncio sem agradecer de novo.
       and coalesce(ultima.body, '') !~* $7
       and coalesce(ultima.body, '') !~* '(digite [0-9]|menu|op[çc][ãa]o [0-9])'
       -- Organização operante, fora do modo external; canal ligado.
       and o.status = $5
       and (o.settings->>'ai_dispatch_mode') is distinct from 'external'
       and coalesce(cs.metadata->'disabled', 'false'::jsonb) <> 'true'::jsonb
       -- Travas duras do contato e dono humano (salvo "IA com o dono").
       and coalesce(ct.force_human, false) = false
       and coalesce(ct.ai_opt_out, false) = false
       and not (
         -- coalesce: assignee_kind NULL (sem dono, o caso comum) faria o
         -- NOT virar NULL e a conversa sumir da varredura.
         coalesce(c.assignee_kind, '') = 'user'
         and coalesce(c.metadata->'ai_com_dono', 'false'::jsonb) <> 'true'::jsonb
       )
       -- Já respondida: mesma régua do drain (outbound não-failed sem
       -- idempotency_key depois da inbound; envio da fila não é resposta).
       and not exists (
         select 1 from messages m
          where m.organization_id = c.organization_id
            and m.conversation_id = c.id
            and m.direction = 'outbound'
            and m.status <> 'failed'
            and not (m.metadata ? 'idempotency_key')
            and m.created_at > ultima.created_at
       )
       -- Sem dispatch vivo para a inbound/conversa (o adiado da PR #71
       -- acorda sozinho; outro em voo já vai virar turno).
       and not exists (
         select 1 from event_log e
          where e.organization_id = c.organization_id
            and e.event_type = 'ai_agent.dispatch_requested'
            and e.status in ('pending', 'processing')
            and (
              e.entity_id = ultima.id
              or e.payload->>'inbound_message_id' = ultima.id::text
              or e.payload->>'conversation_id' = c.id::text
            )
       )
       -- Um despertar por episódio: dispatch desta inbound criado DEPOIS de o
       -- silêncio vencer significa que ela já foi acordada — não reemitir.
       and not exists (
         select 1 from event_log e
          where e.organization_id = c.organization_id
            and e.event_type = 'ai_agent.dispatch_requested'
            and e.created_at > c.bot_silenced_until
            and (
              e.entity_id = ultima.id
              or e.payload->>'inbound_message_id' = ultima.id::text
            )
       )
       -- Sem turno já enfileirado/rodando para a conversa.
       and not exists (
         select 1 from job_queue j
          where j.organization_id = c.organization_id
            and j.contact_id = c.contact_id
            and j.kind = 'inbound_turn'
            and j.status in ('pending', 'running')
            and (
              j.payload->>'inbound_message_id' = ultima.id::text
              or j.payload->>'conversation_id' = c.id::text
            )
       )
     order by c.bot_silenced_until asc
     limit $4
  )
  insert into event_log (organization_id, event_type, entity_kind, entity_id, payload, metadata)
  select organization_id,
         'ai_agent.dispatch_requested',
         'message',
         inbound_id,
         jsonb_build_object(
           'organization_id', organization_id,
           'conversation_id', conversation_id,
           'contact_id', contact_id,
           'channel_session_id', channel_session_id,
           'inbound_message_id', inbound_id
         ),
         jsonb_build_object(
           'source', 'residuo_do_silencio',
           'emitted_at', extract(epoch from now()),
           'bot_silenced_until', bot_silenced_until
         )
    from candidatas
  returning id, organization_id,
            payload->>'conversation_id' as conversation_id,
            payload->>'inbound_message_id' as inbound_message_id`;

/**
 * Uma varredura: emite o dispatch do resíduo e devolve quantos despertou.
 * Nunca lança — acessório do drain, falha vira `warn` e a próxima rodada tenta.
 */
export async function varrerResiduoDoSilencio(
  pool: pg.Pool,
  log: Logger,
  agora: Date = new Date(),
): Promise<number> {
  let client: pg.PoolClient | undefined;
  try {
    client = await pool.connect();
    await client.query('begin');
    const { rows: trava } = await client.query<{ travou: boolean }>(
      'select pg_try_advisory_xact_lock($1) as travou',
      [LOCK_DA_VARREDURA],
    );
    if (trava[0]?.travou !== true) {
      // Outro worker está varrendo agora — ele emite; esta rodada pula.
      await client.query('rollback');
      return 0;
    }
    const { rows } = await client.query<LinhaDoDespertar>(SQL_DO_DESPERTAR, [
      agora.toISOString(),
      JANELA_DO_SILENCIO_VENCIDO_MS,
      JANELA_DA_INBOUND_MS,
      LOTE_DO_RESIDUO,
      STATUS_OPERANTE,
      PADRAO_SQL_ENCERRAMENTO_OU_RECUSA,
      PADRAO_SQL_CONFIRMACAO_AUTOMATICA_RECADO,
    ]);
    await client.query('commit');
    for (const linha of rows) {
      log.info('drain: resíduo do silêncio acordado — dispatch reemitido', {
        event_id: linha.id,
        organization_id: linha.organization_id,
        conversation_id: linha.conversation_id,
        inbound_message_id: linha.inbound_message_id,
      });
    }
    return rows.length;
  } catch (err) {
    if (client) {
      try {
        await client.query('rollback');
      } catch {
        // Rollback falhou: a conexão volta ao pool e o Postgres desfaz a
        // transação abandonada; nada mais a fazer aqui.
      }
    }
    log.warn('drain: varredura do resíduo do silêncio falhou — próxima rodada tenta de novo', {
      error: (err instanceof Error ? err.message : String(err)).slice(0, 160),
    });
    return 0;
  } finally {
    client?.release();
  }
}

let ultimaVarreduraEmMs: number | null = null;

/**
 * A varredura com o freio de frequência, para o tick do drain chamar sempre:
 * roda no máximo uma vez por `INTERVALO_DA_VARREDURA_MS` por processo.
 * Devolve `null` quando o freio segurou a rodada.
 */
export async function varrerResiduoDoSilencioSeDevido(
  pool: pg.Pool,
  log: Logger,
  agora: Date = new Date(),
): Promise<number | null> {
  const agoraMs = agora.getTime();
  if (ultimaVarreduraEmMs !== null && agoraMs - ultimaVarreduraEmMs < INTERVALO_DA_VARREDURA_MS) {
    return null;
  }
  // Carimba ANTES de varrer: rodada que falha também espera o minuto — o
  // freio protege o banco, não só o caminho feliz.
  ultimaVarreduraEmMs = agoraMs;
  return varrerResiduoDoSilencio(pool, log, agora);
}

/** Só para teste: volta ao estado de "nunca varreu". */
export function _reiniciarVarreduraDoResiduo(): void {
  ultimaVarreduraEmMs = null;
}
