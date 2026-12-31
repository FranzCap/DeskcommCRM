import {claimOfJob,type JobClaim} from "../queue/claim";
import {resultadoDoEnvioDoFollowup} from "../edge/crm/send-ledger";
import { parseServiceBoundary } from "@/lib/atendimento/fronteira";
import { requireCurrentServiceBoundary } from "@/lib/atendimento/fronteira-server";
import { falasDaEquipeNoFim, ultimaFalaEDaEquipe } from "@/lib/escalacao/fala-da-equipe";
import { OrgNaoOperanteError } from "@/lib/organizacao/operante";
/**
 * Handler do job `followup_turn` (F3-03; blueprint 1.3) — a peça BUILD da
 * continuidade. A F3-01 (cron persistente) dispara e a F3-02 (tool schedule_followup)
 * agenda a promessa; aqui, NO DISPARO, o harness COMPUTA o delta temporal e injeta o
 * bloco de re-entrada ANTES do turno: "passaram N dias desde a última resposta, você
 * prometeu X, motivo Y, a última coisa que o lead disse foi Z". É a lacuna confirmada
 * em OpenClaw/Hermes que transforma continuação fria em retomada natural.
 *
 * Reusa runAgentTurn (F2-09) por inteiro — sessão fresca, loop de tools, checkpoint,
 * veto. A diferença no PROMPT é a abertura: o bloco temporal entra no SUFIXO (messages),
 * DEPOIS do prefixo cacheável (system do playbook + tools — F2-17), então não
 * invalida o cache org-wide. O delta é RELATIVO ao now do run (clock injetável),
 * nunca persistido estático.
 *
 * A outra diferença é o PONTO DE IA: a chamada principal de um job `followup_turn`
 * sai como `followup_turn`, não `agent_turn` (o turno decide pelo `kind` do job, em
 * `executarTurnoDoAgente`). É o que deixa o painel de provedores escolher um modelo
 * só para o follow-up — sem escolha, vale o da versão publicada, como antes — e o
 * que separa o custo dele em `llm_calls`.
 *
 * Ids de envio (conversa + número) vêm da ROW do lead no harness (fonte confiável),
 * NUNCA do payload do modelo — o cron só carrega o snapshot da promessa (F3-02).
 */
import { z } from 'zod';
import type pg from 'pg';

import { withFields } from '../obs/logger';
import type { JobRow } from '../queue/queue';
import {
  corpoDaMensagem,
  getLeadContext,
  textoDoClienteNaUltimaMensagem,
  type LeadContext,
  type LeadContextMessage,
} from '../edge/crm/get-lead-context';
import { aJanelaRegulatoriaSeAplica } from '@/lib/channels/janela';
import { contextoDoContato, renderizarTextoDeFollowup } from '@/lib/automation/texto-do-followup';
import {
  variaveisDoModeloSchema,
  type VariaveisDoModelo,
} from '@/lib/channels/meta/variaveis-do-fluxo';
import { scheduleCronJob } from '../cron/scheduler';
import { janelaDeEnvioAberta, proximaAberturaDaJanela } from '../pacing/engine';
import { loadChannelKnobs } from '../pacing/store';
import {
  ritualBlocks,
  runAgentTurn,
  type InboundTurnDeps,
  type LeadCheckpointRow,
} from './inbound-turn';
import { MOTIVO_DO_PULO, decidirNoEnvio } from '@/lib/agenda/escolha-no-envio';
import { escolhaDoFluxoPg } from '@/lib/agenda/escolha-no-envio-leitura';
import { protecaoAgendaPg } from '@/lib/agenda/protecao-followup';
import { aplicarPessoaNoComandoAoTurno } from '@/lib/followup/pessoa-no-comando-no-turno';
import { fusoDaOrganizacao } from './fuso-da-org';
import {
  followupPublicadoDoEnrollment,
  proximaAberturaDoFollowup,
} from './janela-de-followup';
import type { LeadStateRow } from './lead-state';
import {
  classifyFollowupReply,
  planFollowupTiming,
  type EsperaParaPlanejar,
  type PropostaDeEsperaBruta,
} from './followup-flow-classify';
import { consultarJevNoFollowup } from '@/lib/ai/decisao/followup';
import { carregarBlocoDoNegocio } from './negocio-do-followup';
import {
  INSTRUCAO_DA_ABORDAGEM_INICIAL,
  deveConsumirPorPausaDeBoasVindas,
  ehAbordagemInicialCentral,
  linhasDoEstadoReal,
} from './abordagem-inicial-central';


const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;


/**
 * Payload que o cron enfileira no disparo (F3-02 grava reason/promise/promised_at/
 * context_snapshot). Tolerante: um follow-up de origem futura (re-entrada iniciada
 * pelo sistema, sem promessa registrada) enfileira sem esses campos e ainda roda —
 * acc3 (variante mínima, sem promessa inventada).
 */
export const followupTurnPayloadSchema = z
  .object({
    reason: z.string().optional(),
    promise: z.string().optional(),
    promised_at: z.string().optional(),
    // Estado real de quem enfileirou (ex.: central de boas-vindas). String é a
    // forma do schedule_followup; objeto/lista de quem enfileira de fora também
    // entra — recusar por formato derrubaria o turno e o estado seguiria fora
    // do prompt (ver abordagem-inicial-central.ts).
    context_snapshot: z
      .union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())])
      .nullable()
      .optional(),
    // Abordagem inicial da central de boas-vindas: teto físico de 1 mensagem,
    // sem agendar retorno neste turno, e consumida se o canal pausou as
    // boas-vindas. Boolean ou 'true' — jsonb escrito à mão chega nas duas.
    central_92: z.union([z.boolean(), z.string()]).optional(),
    boas_vindas_inicial: z.union([z.boolean(), z.string()]).optional(),
    // F3-04: 'template' = re-entrada DETERMINÍSTICA — envia a variante versionada
    // direto pela cadeia de guardrails, sem LLM (custo $0, blueprint). Ausente/'agent'
    // = run normal do agente (comportamento F3-03 intocado).
    // 'retomada' = a equipe devolveu o atendimento ao agente e a última fala é
    // dela (lib/escalacao/retomada-ao-devolver.ts enfileira). O agente continua
    // de onde a pessoa parou — ver `runRetomadaAoDevolver`.
    mode: z.enum(['agent', 'template', 'retomada']).optional(),
    // Onda 5 (Task 5.1): turno DIRIGIDO POR FLUXO (lib/followup/engine.ts enfileira
    // este payload, campo a campo IDÊNTICO ao FollowupJobRequest.payload de lá).
    // Presente ⇒ ramo guardado em runFlowDrivenTurn; ausente ⇒ comportamento LEGADO
    // (schedule_followup / F3-03 / F3-04) intocado — nem lido.
    followup_enrollment_id: z.string().uuid().optional(),
    node_id: z.string().min(1).optional(),
    purpose: z.enum(['send_message', 'classify', 'plan_timing']).optional(),
    prompt_hint: z.string().optional(),
    media_url: z.string().url().max(2000).optional(),
    /** action mode `text` — enviado pela cadeia de guardrails, sem LLM. */
    fixed_body: z.string().min(1).max(4000).optional(),
    /**
     * #4429 — AS OUTRAS REDAÇÕES DO MESMO PASSO, na ORDEM DA VEZ (a preferida
     * primeiro, que é o `fixed_body`). O turno escolhe entre elas com a janela de
     * repetição na mão, na hora do envio. Ausente = uma redação só: o job antigo,
     * já enfileirado, e o passo sem variação seguem byte a byte como antes.
     */
    fixed_variacoes: z.array(z.string().min(1).max(4000)).max(10).optional(),
    /**
     * #2734 — mídia OPCIONAL (imagem, vídeo, áudio ou documento, #2972) por URL
     * do passo `action`/`text`; o `fixed_body` vira a LEGENDA. Opcional: payloads
     * antigos seguem válidos.
     */
    fixed_media_url: z.string().url().max(2000).optional(),
    /** action mode `template` — `message_templates` (texto) ou `meta_templates` (modelo aprovado do canal). */
    template_id: z.string().uuid().optional(),
    /** action mode `template` — de onde sai cada variável do modelo aprovado (nome do contato, campo do negócio). */
    template_values: variaveisDoModeloSchema.optional(),
    /** action mode `ai_message` — modelo aprovado que sai no lugar da IA com a janela de 24 h fechada. */
    fallback_template_id: z.string().uuid().optional(),
    volta_index: z.number().int().optional(),
    volta_total: z.number().int().optional(),
    classes: z.array(z.string()).optional(),
    hint: z.string().optional(),
    // purpose 'plan_timing': as esperas adaptativas do fluxo inteiro, na ordem.
    waits: z
      .array(
        z.object({
          node_id: z.string().min(1),
          label: z.string(),
          min_ms: z.number().int(),
          max_ms: z.number().int(),
          guidance: z.string().optional(),
        }),
      )
      .optional(),
  })
  .passthrough();

/** Resultado de um turno dirigido por fluxo — espelha `TurnResult` de lib/followup/turn-bridge.ts
 *  (agent-engine não importa followup/* — regra dura de dependência numa direção só). */
export type FollowupFlowTurnResult =
  | { kind: 'sent' }
  | { kind: 'skipped'; reason: string }
  | { kind: 'classified'; class: string; reply_body?: string }
  /** Classificar sem resposta ao envio do fluxo: nada a concluir, só o rastro da espera. */
  | { kind: 'awaiting_reply' }
  /**
   * O envio ficou estacionado até `until` (janela fechada) — nem saiu, nem foi
   * recusado. `janelaRegulatoria` é o ESCOPO do canal deste turno: só ele
   * autoriza o dossiê a falar em janela de 24 h (ver `aJanelaRegulatoriaSeAplica`).
   */
  | { kind: 'deferred'; until: Date; reason: string; janelaRegulatoria?: boolean }
  | { kind: 'planned'; propostas: PropostaDeEsperaBruta[]; modelo: string };

/**
 * `InboundTurnDeps` + o callback que fecha o turno dirigido por fluxo de volta
 * no enrollment. Ausente (deps antigo, sem o campo) ⇒ o ramo de fluxo lança um
 * erro claro em vez de silenciosamente não persistir nada — falha alto e cedo,
 * nunca um turno "concluído" que a ponte nunca soube que aconteceu.
 */
export interface FollowupTurnDeps extends InboundTurnDeps {
  completeFollowupTurn?: (
    pool: pg.Pool,
    input: { organizationId: string; enrollmentId: string; nodeId: string; jobId?: string; jobClaim?:JobClaim; result: FollowupFlowTurnResult },
  ) => Promise<void>;
}

/** Duração humana pt-br do intervalo desde a última resposta — só ordem de grandeza. */
function humanizeElapsed(ms: number): string {
  if (ms >= DAY_MS) {
    const days = Math.floor(ms / DAY_MS);
    return days === 1 ? '1 dia' : `${days} dias`;
  }
  if (ms >= HOUR_MS) {
    const hours = Math.floor(ms / HOUR_MS);
    return hours === 1 ? '1 hora' : `${hours} horas`;
  }
  return 'menos de uma hora';
}

/**
 * Bloco temporal de re-entrada. Com promessa → variante completa; sem promessa →
 * variante mínima coerente (acc3), nunca uma promessa inventada. O delta N dias é
 * medido do `now` (clock do run) até a última resposta do lead (última inbound do
 * contexto); sem inbound no contexto, cai numa abertura de retomada sem delta.
 */
export function buildTemporalBlock(input: {
  now: Date;
  reason?: string | undefined;
  promise?: string | undefined;
  promisedAt?: string | undefined;
  /** Estado real do payload (`context_snapshot`) — entra no bloco, não fica no job. */
  contextSnapshot?: unknown;
  lastInbound: { body: string; sentAt: string } | null;
}): string {
  const parts: string[] = [];

  if (input.lastInbound !== null) {
    const elapsedMs = input.now.getTime() - Date.parse(input.lastInbound.sentAt);
    parts.push(
      Number.isNaN(elapsedMs)
        ? 'Você está retomando o contato com o lead após o intervalo combinado.'
        : `Passaram ${humanizeElapsed(Math.max(0, elapsedMs))} desde a última resposta do lead.`,
    );
  } else {
    parts.push('Você está retomando o contato com o lead; não há resposta recente registrada na conversa.');
  }

  const promise = input.promise?.trim();
  if (promise) {
    parts.push(
      input.promisedAt ? `Você prometeu: ${promise} (para ${input.promisedAt}).` : `Você prometeu: ${promise}.`,
    );
  }

  const reason = input.reason?.trim();
  if (reason) {
    parts.push(`Motivo do follow-up: ${reason}.`);
  }

  // O estado real DEPOIS do motivo e ANTES da última fala: é ele que diz o
  // próximo passo (confirmar e-mail, perfil, QR) e qual link vale. Sem isto o
  // modelo só tinha reason/promise e preenchia o resto com bolha genérica e
  // link inventado.
  parts.push(...linhasDoEstadoReal(input.contextSnapshot));

  if (input.lastInbound !== null) {
    parts.push(`A última coisa que o lead disse foi: "${input.lastInbound.body}".`);
  }

  return parts.join(' ');
}

/** Abertura do follow-up: bloco temporal no topo do sufixo + o ritual padrão. */
function buildFollowupOpeningMessage(
  temporalBlock: string,
  previous: LeadCheckpointRow | null,
  leadState: LeadStateRow | null,
  context: LeadContext,
  notesIndexBlock: string,
  projeta = false,
  abordagemInicialCentral = false,
  objetivoLegado?: string,
): string {
  return [
    'Follow-up agendado: você havia combinado retornar a este lead — NÃO houve nova mensagem dele desde então.',
    '',
    '## Contexto temporal do follow-up',
    temporalBlock,
    '',
    ...(abordagemInicialCentral ? [INSTRUCAO_DA_ABORDAGEM_INICIAL, ''] : []),
    ...(objetivoLegado ? ['## Objetivo deste retorno', objetivoLegado, ''] : []),
    ...ritualBlocks(previous, leadState, context, notesIndexBlock, projeta),
    '',
    'Retome a conversa com naturalidade usando a tool send_message — NUNCA escreva a resposta como texto direto',
    '(texto fora de tool é descartado pelo runtime). Use get_lead_context se precisar reler o contexto.',
    'Houve avanço REAL no funil neste turno? Marque-o com update_lead_state (só o próximo estágio válido).',
    'Aprendeu algo durável sobre o lead? Salve com save_lead_note (a headline entra no índice de memória).',
  ].join('\n');
}

/**
 * Abertura do passo de IA de um FLUXO de follow-up. PURA, exportada para teste.
 *
 * Não reusa o cabeçalho de `buildFollowupOpeningMessage` ("você havia combinado
 * retornar a este lead") porque, num fluxo, ele é FALSO na maioria dos casos: o
 * passo sai porque a EQUIPE armou o fluxo (card entrou numa etapa, silêncio,
 * acionamento manual), não por uma promessa do agente. Medido: num fluxo de
 * boas-vindas por etapa, com o contato sem conversa nenhuma, o modelo leu a
 * promessa inventada e escreveu "aquela obra que conversamos".
 *
 * A ordem: o ritual (histórico, estado), o NEGÓCIO e só então a orientação do
 * passo — a instrução do dono do fluxo é a última palavra.
 */
export function buildFlowStepOpeningMessage(
  temporalBlock: string,
  ritual: string[],
  negocioBlock: string,
  promptHint: string | undefined,
  abordagemInicialCentral = false,
): string {
  const partes = [
    'Passo de um fluxo de follow-up: a equipe configurou esta mensagem para sair agora. Não presuma',
    'conversa nem combinado que não estejam no histórico abaixo — se o histórico está vazio, este é o primeiro contato.',
    '',
    '## Contexto temporal do follow-up',
    temporalBlock,
    '',
    ...ritual,
    '',
  ];
  if (negocioBlock !== '') partes.push(negocioBlock, '');
  if (abordagemInicialCentral) partes.push(INSTRUCAO_DA_ABORDAGEM_INICIAL, '');
  partes.push(
    'Escreva a mensagem usando a tool send_message — NUNCA escreva a resposta como texto direto',
    '(texto fora de tool é descartado pelo runtime). Use get_lead_context se precisar reler o contexto.',
    'Houve avanço REAL no funil neste turno? Marque-o com update_lead_state (só o próximo estágio válido).',
    'Aprendeu algo durável sobre o lead? Salve com save_lead_note (a headline entra no índice de memória).',
  );
  if (promptHint) partes.push('', '## Objetivo do passo do fluxo', promptHint, '', 'Escreva com suas palavras. A orientação acima é objetivo/fato, nunca texto para copiar ou enviar como está.');
  return partes.join('\n');
}

/** Última mensagem inbound do contexto (a "última coisa que o lead disse" — Z). */
function lastInboundOf(context: LeadContext): { body: string; sentAt: string } | null {
  for (let i = context.messages.length - 1; i >= 0; i -= 1) {
    const m = context.messages[i]!;
    if (m.direction === 'inbound') {
      return { body: m.body, sentAt: m.sent_at };
    }
  }
  return null;
}

/**
 * A última inbound, mas SÓ se veio depois da última outbound — "nada de novo
 * desde a última vez que falamos" vira `null` (onda 5: o classify SÓ tem algo
 * pra classificar quando o lead respondeu DEPOIS do nosso último envio).
 */
function lastInboundSinceLastOutbound(context: LeadContext): LeadContextMessage | null {
  let lastOutboundAt: number | null = null;
  for (const m of context.messages) {
    if (m.direction === 'outbound') lastOutboundAt = Date.parse(m.sent_at);
  }
  for (let i = context.messages.length - 1; i >= 0; i -= 1) {
    const m = context.messages[i]!;
    if (m.direction === 'inbound') {
      const at = Date.parse(m.sent_at);
      return lastOutboundAt === null || at > lastOutboundAt ? m : null;
    }
  }
  return null;
}

/**
 * Quando o fluxo fechou o seu último envio (`action_sent`) — o marco a partir do
 * qual o que o lead escreve é RESPOSTA ao fluxo. `null` quando o fluxo ainda não
 * mandou nada (classificar logo depois do acionamento).
 */
async function envioDoFluxoFechadoEm(pool: pg.Pool, orgId: string, enrollmentId: string): Promise<Date | null> {
  const { rows } = await pool.query<{ fechado_em: Date | null }>(
    `select max(created_at) as fechado_em from followup_enrollment_events
      where organization_id = $1 and enrollment_id = $2 and event_type = 'action_sent'`,
    [orgId, enrollmentId],
  );
  return rows[0]?.fechado_em ?? null;
}

/**
 * A resposta do lead ao envio DO FLUXO: a última inbound com texto depois da
 * mensagem que o fluxo mandou — mesmo que o agente ou uma pessoa tenha
 * respondido no meio. "Depois do último outbound de qualquer um"
 * (`lastInboundSinceLastOutbound`) perdia exatamente o caso comum numa
 * organização com agente ativo: o lead responde, o agente responde antes de o
 * job de classificar rodar, e a resposta some — o fluxo saía por "sem resposta"
 * com o cliente tendo respondido.
 *
 * A mensagem do fluxo é o último outbound até `envioFechadoEm` (o passo de envio
 * fecha DEPOIS de a mensagem sair). A POSIÇÃO no histórico decide, não o
 * horário: `sent_at` aqui vem truncado no segundo, e a resposta que chega no
 * mesmo segundo do fechamento continua depois da mensagem na lista.
 *
 * Mídia usa o corpo que o contexto já compõe (transcrição/descrição quando
 * houver); inbound sem texto nenhum não vira pergunta ao modelo.
 *
 * ponytail: se a mensagem do fluxo saiu da janela do histórico (`historyLimit`),
 * vale o horário, no segundo — a resposta que chegou entre o envio e o
 * fechamento do passo fica de fora só nesse caso.
 */
function respostaAoEnvioDoFluxo(context: LeadContext, envioFechadoEm: Date): LeadContextMessage | null {
  const limite = envioFechadoEm.getTime();
  const envio = context.messages.findLastIndex((m) => m.direction === 'outbound' && Date.parse(m.sent_at) <= limite);
  const piso = Math.floor(limite / 1000) * 1000;
  const resposta = context.messages
    .slice(envio + 1)
    .findLast((m) => m.direction === 'inbound' && m.body.trim() !== '' && (envio >= 0 || Date.parse(m.sent_at) >= piso));
  return resposta ?? null;
}

/**
 * O id, em `messages`, da resposta que o contexto escolheu — o contexto não o
 * carrega (ele vai inteiro ao modelo, e um id por mensagem seria ruído pago).
 * Pela conversa do contexto, pelo texto e pelo segundo em que chegou: o
 * `sent_at` do contexto vem truncado no segundo (`isoLocalComOffset`). Duas
 * respostas iguais no mesmo segundo são a mesma resposta para quem compara, e a
 * ordem é a do histórico (`sent_at desc, id desc`). `null` quando não acha — a
 * única mensagem que não cabe no orçamento sai do contexto cortada ao meio.
 */
async function idDaResposta(
  pool: pg.Pool,
  orgId: string,
  conversationId: string | null,
  resposta: LeadContextMessage,
): Promise<string | null> {
  if (conversationId === null) return null;
  const { rows } = await pool.query<{ id: string }>(
    `select id from messages
      where organization_id = $1 and conversation_id = $2 and direction = 'inbound' and body = $3
        and sent_at >= $4::timestamptz and sent_at < $4::timestamptz + interval '1 second'
      order by sent_at desc, id desc
      limit 1`,
    [orgId, conversationId, resposta.body, resposta.sent_at],
  );
  return rows[0]?.id ?? null;
}

/**
 * Handler de `followup_turn` para o registry do daemon (main.ts). Resolve os ids de
 * envio da row do lead (nunca do payload) e injeta o bloco temporal no sufixo antes
 * de delegar ao núcleo compartilhado do run (runAgentTurn).
 */
export function createFollowupTurnHandler(deps: FollowupTurnDeps) {
  return async (job: JobRow, pool: pg.Pool, ctx: { workerId: string }): Promise<void> => {
    const tenantId = job.organization_id;
    const leadId = job.contact_id;
    if (leadId === null) {
      throw new Error('job followup_turn sem contact_id — o CHECK da fila deveria impedir');
    }
    const payload = followupTurnPayloadSchema.parse(job.payload);

    const boundary = parseServiceBoundary(job.payload.service_boundary);
    await requireCurrentServiceBoundary(pool, boundary);
    const { rows: targetRows } = await pool.query<{ channel_session_id: string; archived_at: string | null; canal_desativado: string | null; boas_vindas_pausada: string | null }>(
      `select c.channel_session_id, to_jsonb(cs)->>'archived_at' as archived_at, to_jsonb(cs)->'metadata'->>'disabled' as canal_desativado, to_jsonb(cs)->'metadata'->>'boas_vindas_pausada' as boas_vindas_pausada from conversations c
       join channel_sessions cs on cs.id=c.channel_session_id and cs.organization_id=c.organization_id
       where c.organization_id=$1 and c.id=$2 and c.contact_id=$3`,
      [tenantId, boundary!.conversation_id, leadId]);
    if (!targetRows[0]) throw new Error('conversa de origem indisponível');
    if (targetRows[0].archived_at) throw new Error('canal arquivado');
    // Canal DESATIVADO (#2329): consumir SEM ERRO, em vez de `throw`.
    //
    // `throw` mandava o job para a fila de retentativa: 5 tentativas gastas para
    // descartar uma mensagem que não pode sair, e no fim um `dead` com o aviso
    // CRÍTICO "Job descartado" na Central — UM por follow-up, sem ninguém poder
    // fazer nada (o canal continua desligado). O desfecho próprio é este: o job
    // termina `done`, com o motivo no log, sem pagar o turno de modelo nem
    // acender alerta.
    //
    // `turn_discarded` NÃO é gravado aqui, ao contrário do descarte por
    // organização parada (migration 0501): lá a reativação reenfileira porque o
    // `claim` não entrega inscrição com a org parada; com o CANAL pausado não há
    // essa barreira, e o evento enfileiraria um turno novo a cada recheck até o
    // operador religar — justamente a reação que esta issue está barrando.
    if (targetRows[0].canal_desativado === 'true') {
      deps.log?.info('followup_turn: canal desativado — turno consumido sem rodar', {
        job_id: job.id,
        tenant_id: tenantId,
        lead_id: leadId,
        motivo: 'canal_desativado',
      });
      return;
    }
    const target: ReentrySendTarget = { tenantId, leadId, conversationId: boundary!.conversation_id, channelSessionId: targetRows[0]!.channel_session_id };

    // BOAS-VINDAS PAUSADAS NO CANAL (`metadata.boas_vindas_pausada`): a
    // abordagem inicial da central é CONSUMIDA sem enviar e sem erro — mesmo
    // desfecho do canal desativado acima, pelo mesmo motivo (throw = retry até
    // `dead` com alerta crítico por uma mensagem que não pode sair). Só a
    // abordagem inicial: o suporte inbound é outro job, não passa por aqui, e
    // quem escreveu para a central continua sendo atendido. Num passo de
    // fluxo, o enrollment é fechado como `skipped` para não ficar esperando um
    // turno que já terminou.
    const abordagemInicialCentral = ehAbordagemInicialCentral(payload);
    if (deveConsumirPorPausaDeBoasVindas(payload, targetRows[0].boas_vindas_pausada)) {
      deps.log?.info('followup_turn: boas-vindas pausadas no canal — abordagem inicial consumida sem enviar', {
        job_id: job.id,
        tenant_id: tenantId,
        lead_id: leadId,
        motivo: 'boas_vindas_pausada',
      });
      if (
        payload.followup_enrollment_id !== undefined &&
        payload.node_id !== undefined &&
        deps.completeFollowupTurn
      ) {
        await deps.completeFollowupTurn(pool, {
          jobId: job.id,
          jobClaim: claimOfJob(job),
          organizationId: tenantId,
          enrollmentId: payload.followup_enrollment_id,
          nodeId: payload.node_id,
          result: { kind: 'skipped', reason: 'boas_vindas_pausada' },
        });
      }
      return;
    }

    // A INSCRIÇÃO PRECISA ESTAR VIVA ANTES DE QUALQUER EFEITO. O turno já
    // enfileirado sobrevive ao fluxo: apagar o fluxo pela rota apaga as
    // inscrições (#1913) e o `cron_jobs` do adiamento para a janela continua de
    // pé, mas a checagem de atualidade só rodava no `complete` — DEPOIS do
    // envio. A mensagem de um fluxo apagado saía calada, e o job terminava
    // `done`. A MESMA régua do caminho inline (`enviarTextoFixoPendente`,
    // `lib/followup/enviar-texto-fixo.ts`): inscrição existente, no MESMO nó, e
    // em estado que anda (`active`/`waiting_reply`). Fora disso o turno termina
    // sem tocar a cadeia; o worker fecha o job como `done` no caminho normal.
    //
    // `node_id` ausente NÃO é descartado aqui de propósito: payload de fluxo
    // sem nó é defeito de programação e segue falhando alto em
    // `runFlowDrivenTurn`, como falhava.
    if (payload.followup_enrollment_id !== undefined && payload.node_id !== undefined) {
      // PESSOA NO COMANDO: a política de handoff do fluxo vale também para a
      // conversa assumida à mão, que não emite `ai.handoff_triggered`. Com
      // `pause` o passo é ADIADO e confere de novo (o mesmo `deferred` da janela
      // de envio, abaixo); cancelada, a inscrição cai no descarte logo abaixo.
      if (payload.purpose === 'send_message') {
        const agora = (deps.clock ?? ((): Date => new Date()))();
        const pessoa = await aplicarPessoaNoComandoAoTurno(
          pool,
          {
            organizationId: tenantId,
            enrollmentId: payload.followup_enrollment_id,
            nodeId: payload.node_id,
            contactId: leadId,
            passoDeTexto: true,
          },
          agora,
        );
        if (pessoa !== null) {
          withFields(deps.log, {
            job_id: job.id,
            tenant_id: tenantId,
            lead_id: leadId,
            enrollment_id: payload.followup_enrollment_id,
          }).info('turno de fluxo não fala por cima de quem assumiu a conversa', {
            inscricao: pessoa.kind,
            ...(pessoa.kind === 'adiada' ? { next_run_at: pessoa.ate.toISOString() } : {}),
          });
        }
        if (pessoa?.kind === 'adiada') {
          const complete = deps.completeFollowupTurn;
          if (!complete) {
            throw new Error(
              'passo adiado por pessoa no comando sem completeFollowupTurn — o enrollment não saberia do adiamento',
            );
          }
          await rescheduleReentry(pool, { tenantId, leadId, jobId: job.id, at: pessoa.ate, payload: job.payload });
          await complete(pool, {
            jobId: job.id,
            jobClaim: claimOfJob(job),
            organizationId: tenantId,
            enrollmentId: payload.followup_enrollment_id,
            nodeId: payload.node_id,
            result: {
              kind: 'deferred',
              until: pessoa.ate,
              reason: 'pessoa_no_comando',
              janelaRegulatoria: await janelaRegulatoriaDoCanal(pool, tenantId, target.channelSessionId),
            },
          });
          return;
        }
      }
      const { rows: inscricaoRows } = await pool.query<{ current_node_id: string; status: string }>(
        `select current_node_id, status from followup_enrollments where organization_id = $1 and id = $2 limit 1`,
        [tenantId, payload.followup_enrollment_id],
      );
      const inscricao = inscricaoRows[0];
      const viva =
        inscricao !== undefined &&
        inscricao.current_node_id === payload.node_id &&
        (inscricao.status === 'active' || inscricao.status === 'waiting_reply');
      if (!viva) {
        withFields(deps.log, {
          job_id: job.id,
          tenant_id: tenantId,
          lead_id: leadId,
          enrollment_id: payload.followup_enrollment_id,
        }).info('turno de fluxo descartado — a inscrição não está mais viva', {
          motivo: inscricao === undefined ? 'inscricao_ausente' : 'fora_do_no_ou_encerrada',
          status: inscricao?.status ?? null,
          no_do_payload: payload.node_id,
          no_atual: inscricao?.current_node_id ?? null,
        });
        // #2262 — O DESCARTE DURANTE A PAUSA NÃO PODE SER SILÉNCIO.
        //
        // Apagada, encerrada ou em outro nó: não há nada a reenfileirar, e o
        // silêncio acima está certo. PAUSADA é o caso oposto — a inscrição
        // continua viva no MESMO nó (`paused_handoff` do handoff humano,
        // `paused_manual` da intervenção), com um consumidor de retomada em
        // `lib/followup/reactivity.ts` / `lib/followup/intervencao.ts`. Sem
        // rastro, o último evento da estadia continua sendo o `turn_enqueued`
        // deste job: na retomada o motor lê `actionEnqueued = waitElapsed &&
        // !turnoDaAcaoDescartado(...)` como "turno em voo", não enfileira nada
        // (só recheca) e a sequência fica parada no nó até o dead-man marcá-la
        // `dead` com `action_turn_never_completed` — motivo falso, porque quem
        // descartou foi a pausa.
        //
        // `turn_discarded` é o rastro que JÁ existe para isto (migration 0501,
        // mesma chave `…:descartado` que não conta como passo em
        // `fn_followup_job_current`): o motor enfileira um turno novo no
        // primeiro tick depois da retomada. Escrito aqui pelo worker — sem
        // `auth.uid()`, o gatilho `fn_followup_generation_write` deixa o
        // servidor gravar; pela sessão, um manager continuaria recusado.
        if (
          inscricao !== undefined &&
          inscricao.current_node_id === payload.node_id &&
          (inscricao.status === 'paused_handoff' || inscricao.status === 'paused_manual') &&
          payload.purpose === 'send_message'
        ) {
          await pool.query(
            `insert into followup_enrollment_events
               (organization_id, enrollment_id, node_id, event_type, payload, idempotency_key)
             values ($1, $2, $3, 'turn_discarded', $4, $5)
             on conflict (enrollment_id, idempotency_key) where idempotency_key is not null do nothing`,
            [
              tenantId,
              payload.followup_enrollment_id,
              payload.node_id,
              { job_id: job.id, motivo: 'inscricao_pausada' },
              `${typeof job.payload.source_step_key === 'string' && job.payload.source_step_key !== ''
                ? job.payload.source_step_key
                : job.id}:descartado`,
            ],
          );
        }
        return;
      }
    }

    const clock = deps.clock ?? ((): Date => new Date());

    // #490 — a janela PRÓPRIA vale só para envio proativo dirigido por fluxo.
    // `classify` e `plan_timing` não falam com o cliente e podem rodar a qualquer
    // hora. Retornos prometidos via `schedule_followup` continuam fora deste
    // recorte: eles não têm enrollment/agent pinado, e a issue deixou essa regra
    // explicitamente em aberto para uma decisão separada.
    if (payload.followup_enrollment_id !== undefined && payload.purpose === 'send_message') {
      const followup = await followupPublicadoDoEnrollment(
        pool,
        tenantId,
        payload.followup_enrollment_id,
      );
      const sendWindow =
        typeof followup === 'object' && followup !== null
          ? (followup as { send_window?: unknown }).send_window
          : null;
      if (sendWindow !== null && sendWindow !== undefined) {
        const runLog = withFields(deps.log, {
          job_id: job.id,
          tenant_id: tenantId,
          lead_id: leadId,
          enrollment_id: payload.followup_enrollment_id,
        });
        const agora = clock();
        const fuso = await fusoDaOrganizacao(pool, tenantId, runLog);
        const proximaAbertura = proximaAberturaDoFollowup(followup, fuso, agora);
        if (proximaAbertura !== null) {
          const complete = deps.completeFollowupTurn;
          if (!complete || payload.node_id === undefined) {
            throw new Error(
              'follow-up adiado pela janela própria sem completeFollowupTurn/node_id — o enrollment não saberia do adiamento',
            );
          }
          await rescheduleReentry(pool, {
            tenantId,
            leadId,
            jobId: job.id,
            at: proximaAbertura,
            payload: job.payload,
          });
          runLog.info('follow-up adiado pela janela própria do agente', {
            next_run_at: proximaAbertura.toISOString(),
            timezone: fuso,
          });
          // O adiamento VOLTA para o enrollment, como o da janela anti-ban em
          // `runFlowDrivenTurn`. Sem isto o motor lê a espera como worker morto:
          // o dead-man da ação esgota ~11h e marca `dead` um enrollment cujo
          // envio ia sair na abertura — e o padrão desta faixa (sexta 18h →
          // segunda 9h) já espera 63h.
          await complete(pool, {
            jobId: job.id,
            jobClaim: claimOfJob(job),
            organizationId: tenantId,
            enrollmentId: payload.followup_enrollment_id,
            nodeId: payload.node_id,
            result: {
              kind: 'deferred',
              until: proximaAbertura,
              reason: 'followup_send_window',
              janelaRegulatoria: await janelaRegulatoriaDoCanal(pool, tenantId, target.channelSessionId),
            },
          });
          return;
        }
      }
    }

    // Onda 5 (Task 5.1): turno DIRIGIDO POR FLUXO — guard exclusivo, nunca cai nos
    // caminhos legados abaixo (F3-03/F3-04 seguem intocados quando o campo falta).
    if (payload.followup_enrollment_id !== undefined) {
      try {
        await runFlowDrivenTurn(deps, job, pool, ctx, clock, target, {
          enrollmentId: payload.followup_enrollment_id,
          nodeId: payload.node_id,
          purpose: payload.purpose,
          promptHint: payload.prompt_hint,
          mediaUrl: payload.media_url,
          fixedBody: payload.fixed_body,
          fixedVariacoes: payload.fixed_variacoes,
          fixedMediaUrl: payload.fixed_media_url,
          templateId: payload.template_id,
          templateValues: payload.template_values,
          fallbackTemplateId: payload.fallback_template_id,
          abordagemInicialCentral,
          contextSnapshot: payload.context_snapshot,
          voltaIndex: payload.volta_index,
          voltaTotal: payload.volta_total,
          classes: payload.classes,
          hint: payload.hint,
          waits: payload.waits,
        });
      } catch (err) {
        // A organização parou com este turno JÁ rodando: a suspensão só descarta o
        // `pending`, e o envio foi barrado aqui. O erro segue para a fila cancelar o
        // job (`terminal`), mas antes o motor precisa saber que o turno saiu sem
        // enviar — senão a reativação lê o cancelamento como worker morto e o
        // dead-man mata a inscrição com `action_turn_never_completed`.
        if (err instanceof OrgNaoOperanteError && payload.purpose === 'send_message') {
          await pool.query('select public.fn_followup_turno_descartado($1, $2)', [tenantId, job.id]);
        }
        throw err;
      }
      return;
    }

    // Retomar ao devolver: continua o que a equipe começou. Caminho próprio
    // porque a abertura de follow-up ("NÃO houve nova mensagem dele desde
    // então", o bloco temporal) contaria ao modelo uma história errada.
    if (payload.mode === 'retomada') {
      await runRetomadaAoDevolver(deps, job, pool, ctx, target);
      return;
    }

    // Legado determinístico (`mode:'template'` ou `fixed_body` de boas-vindas)
    // nunca envia corpo pronto: vira objetivo/fato e quem escreve é o agente.
    const objetivoLegado =
      payload.mode === 'template'
        ? 'Retome o contato com suas palavras a partir do histórico e dos fatos reais. Este retorno era um modelo pronto antigo; não copie modelo nenhum.'
        : payload.fixed_body
          ? `Objetivo migrado de uma mensagem antiga pronta. Escreva uma mensagem nova, com suas palavras, preservando só fatos, links e valores necessários. Não copie esta redação: ${payload.fixed_body}`
          : undefined;

    await runAgentTurn(deps, job, pool, ctx, {
      channelSessionId: target.channelSessionId,
      conversationId: target.conversationId,
      // Abordagem inicial da central: UMA mensagem física neste turno (bolha e
      // foto contam no mesmo teto) e nenhum retorno agendado a partir dele.
      // Fora dela, nada muda — o teto global e o schedule_followup seguem como
      // estavam para todos os outros agentes.
      ...(abordagemInicialCentral ? { maxSendsPerTurn: 1, semAgendarFollowup: true, abordagemInicialCentral: true } : {}),
      buildOpening: ({ previous, leadState, context, notesIndexBlock, projeta }) => {
        const temporalBlock = buildTemporalBlock({
          now: clock(),
          reason: payload.reason,
          promise: payload.promise,
          promisedAt: payload.promised_at,
          contextSnapshot: payload.context_snapshot,
          lastInbound: lastInboundOf(context),
        });
        return buildFollowupOpeningMessage(
          temporalBlock,
          previous,
          leadState,
          context,
          notesIndexBlock,
          projeta,
          abordagemInicialCentral,
          objetivoLegado,
        );
      },
    });
  };
}

/** Quantas mensagens do fim da conversa o turno de retomada lê para achar as falas da equipe. */
const FALAS_DA_EQUIPE_LIDAS = 8;

/**
 * Abertura do turno de RETOMADA (retomar ao devolver): a equipe atendeu, a
 * última fala é dela, e o atendimento voltou ao agente. As falas vão na
 * íntegra porque é delas que o agente continua (o orçamento que a pessoa
 * mandou, a condição que ela ofereceu) — o resumo do checkpoint conta o que foi
 * decidido, não o que foi dito. Exportada PURA para teste, como as irmãs.
 */
export function buildRetomadaOpeningMessage(
  falasDaEquipe: readonly string[],
  previous: LeadCheckpointRow | null,
  leadState: LeadStateRow | null,
  context: LeadContext,
  notesIndexBlock: string,
  projeta = false,
): string {
  const falas = falasDaEquipe
    .map((t) => t.trim())
    .filter((t) => t !== '')
    .map((t) => `- "${t}"`);
  return [
    'Retomada após atendimento da equipe: uma pessoa da equipe atendeu este cliente e acabou de devolver o atendimento a você.',
    'A última mensagem da conversa é da equipe — o cliente ainda NÃO respondeu a ela.',
    '',
    '## O que a equipe acabou de enviar ao cliente',
    ...(falas.length > 0 ? falas : ['(a equipe enviou um arquivo ou mídia sem texto — veja no histórico)']),
    '',
    ...ritualBlocks(previous, leadState, context, notesIndexBlock, projeta),
    '',
    'Continue o atendimento a partir do que a equipe enviou, seguindo as suas instruções (por exemplo: confirmar',
    'se o cliente recebeu e conduzir ao próximo passo). NÃO repita o que a equipe já disse e não se apresente de novo.',
    'Responda usando a tool send_message — NUNCA escreva a resposta como texto direto',
    '(texto fora de tool é descartado pelo runtime). Use get_lead_context se precisar reler o contexto.',
    'Houve avanço REAL no funil neste turno? Marque-o com update_lead_state (só o próximo estágio válido).',
    'Aprendeu algo durável sobre o lead? Salve com save_lead_note (a headline entra no índice de memória).',
  ].join('\n');
}

/**
 * Turno de RETOMADA. O consumidor do evento já decidiu enfileirar, mas entre a
 * decisão e este instante o mundo pode ter andado — e falar por cima seria o
 * defeito que a opção existe para evitar. Então confere DE NOVO, com a mesma
 * régua (`lib/escalacao/fala-da-equipe.ts`):
 *
 *   - a última fala ainda é da equipe? Se o cliente escreveu, o turno de
 *     resposta normal responde; se a IA ou um fluxo já falou, não há o que
 *     retomar. Nos dois casos, no-op sem gastar modelo;
 *   - nasceu um follow-up vivo para o contato? Uma voz só: ele fala.
 *
 * O resto dos portões é do núcleo (`runAgentTurn`) e da cadeia de envio:
 * passagem para humano/`force_human`, elegibilidade, janela anti-ban e o veto
 * do before-send (bloqueio, opt-out). A fronteira de atendimento já foi
 * conferida no topo do handler.
 */
async function runRetomadaAoDevolver(
  deps: FollowupTurnDeps,
  job: JobRow,
  pool: pg.Pool,
  ctx: { workerId: string },
  target: ReentrySendTarget,
): Promise<void> {
  const runLog = withFields(deps.log, { job_id: job.id, tenant_id: target.tenantId, lead_id: target.leadId });
  const { rows } = await pool.query<{
    direction: string;
    sent_via: string | null;
    type: string;
    body: string | null;
    media_url: string | null;
    media_storage_path: string | null;
    media_derived_text: string | null;
  }>(
    `select direction, sent_via, type, body, media_url, media_storage_path, media_derived_text
       from messages
      where organization_id = $1 and conversation_id = $2
        and coalesce(metadata->>'dispatch_mode', '') <> 'institutional'
      order by coalesce(sent_at, created_at) desc, created_at desc, id desc
      limit $3`,
    [target.tenantId, target.conversationId, FALAS_DA_EQUIPE_LIDAS],
  );
  if (!ultimaFalaEDaEquipe(rows[0])) {
    runLog.info('retomada no-op — a última fala já não é da equipe', {
      ultima_direcao: rows[0]?.direction ?? null,
      ultimo_envio: rows[0]?.sent_via ?? null,
    });
    return;
  }
  const { rows: vivos } = await pool.query<{ id: string }>(
    `select id from followup_enrollments
      where organization_id = $1 and contact_id = $2
        and status in ('active','waiting_reply','paused_handoff','paused_manual')
      limit 1`,
    [target.tenantId, target.leadId],
  );
  if (vivos.length > 0) {
    runLog.info('retomada no-op — há follow-up vivo para o contato (uma voz só)', {
      enrollment_id: vivos[0]!.id,
    });
    return;
  }
  const falas = falasDaEquipeNoFim(rows).map((m) => corpoDaMensagem(m));
  await runAgentTurn(deps, job, pool, ctx, {
    channelSessionId: target.channelSessionId,
    conversationId: target.conversationId,
    buildOpening: ({ previous, leadState, context, notesIndexBlock, projeta }) =>
      buildRetomadaOpeningMessage(falas, previous, leadState, context, notesIndexBlock, projeta),
  });
}

interface ReentrySendTarget {
  tenantId: string;
  leadId: string;
  channelSessionId: string;
  conversationId: string;
}

/**
 * Onda 5 (Task 5.1) — turno dirigido por fluxo (`payload.followup_enrollment_id`
 * presente). Roteia pelos 3 `purpose` que `lib/followup/node-handlers.ts` pode
 * pedir; ao terminar, chama `deps.completeFollowupTurn` (injetado — a ponte de
 * verdade vive em `lib/followup/turn-bridge.ts`, que este arquivo NUNCA importa:
 * agent-engine não conhece followup/*, só o callback).
 */
async function runFlowDrivenTurn(
  deps: FollowupTurnDeps,
  job: JobRow,
  pool: pg.Pool,
  ctx: { workerId: string },
  clock: () => Date,
  target: ReentrySendTarget,
  input: {
    enrollmentId: string;
    nodeId: string | undefined;
    purpose: 'send_message' | 'classify' | 'plan_timing' | undefined;
    promptHint: string | undefined;
    mediaUrl: string | undefined;
    fixedBody: string | undefined;
    /** #4429 — as redações do MESMO passo, na ordem da vez (a preferida primeiro). */
    fixedVariacoes: string[] | undefined;
    /** #2734 — mídia opcional (imagem, vídeo, áudio ou documento) do passo `action`/`text`. */
    fixedMediaUrl: string | undefined;
    templateId: string | undefined;
    templateValues: VariaveisDoModelo | undefined;
    fallbackTemplateId: string | undefined;
    voltaIndex: number | undefined;
    voltaTotal: number | undefined;
    classes: string[] | undefined;
    hint: string | undefined;
    waits: EsperaParaPlanejar[] | undefined;
    /** Abordagem inicial da central marcada no payload — mesmas travas do legado. */
    abordagemInicialCentral?: boolean;
    /** Estado real do payload (`context_snapshot`), para o bloco de abertura. */
    contextSnapshot?: unknown;
  },
): Promise<void> {
  if (input.nodeId === undefined || input.purpose === undefined) {
    throw new Error('followup_turn dirigido por fluxo sem node_id/purpose no payload — payload do engine incompleto');
  }
  const complete = deps.completeFollowupTurn;
  if (!complete) {
    throw new Error(
      'followup_turn dirigido por fluxo sem completeFollowupTurn nos deps do handler — a ponte não foi injetada na wiring (workers/agent-worker/main.ts)',
    );
  }
  const { enrollmentId, nodeId } = input;
  const runLog = withFields(deps.log, { job_id: job.id, tenant_id: target.tenantId, lead_id: target.leadId, enrollment_id: enrollmentId });

  if (input.purpose === 'send_message') {
    // #3813 — O PULO PELA AGENDA ACONTECE ANTES DE QUALQUER GASTO, E TEM NOME.
    //
    // A escolha do FLUXO (`quando_ha_compromisso` na configuração publicada do
    // follow-up) vale aqui como vale no caminho inline (`enviar-texto-fixo.ts`).
    // Sem esta leitura o worker `pg` seguia no padrão `adiar` e um fluxo em
    // `nao_enviar` nunca pulava — e, quando pulasse pela guarda do envio, o
    // `AgendaPuladoError` subia como falha do run (o passo não tem desfecho).
    //
    // A leitura da proteção só é paga pela escolha que pode pular: em `adiar`
    // (padrão) e em `enviar` esta decisão NUNCA é `pular`, então o caminho de
    // hoje — inclusive o adiamento, que continua acontecendo na guarda do envio
    // e re-agendando o job — não muda nem custa uma consulta a mais.
    const escolhaDaAgenda = await escolhaDoFluxoPg(pool, target.tenantId, enrollmentId);
    if (escolhaDaAgenda === 'nao_enviar') {
      const decisaoDaAgenda = decidirNoEnvio(
        await protecaoAgendaPg(pool, target.tenantId, target.leadId, clock()),
        escolhaDaAgenda,
      );
      if (decisaoDaAgenda.acao === 'pular') {
        runLog.info('passo do fluxo pulado — o contato tem horário marcado', {
          motivo: MOTIVO_DO_PULO,
          appointment_id: decisaoDaAgenda.appointment_id,
          node_id: nodeId,
        });
        // O desfecho NOMEADO do pulo: o mesmo canal dos outros pulos deste
        // arquivo (mídia recusada, modelo que não pode sair) — um `skipped`
        // com o motivo, nunca um envio que não aconteceu em silêncio.
        await complete(pool, {
          jobId: job.id,
          jobClaim: claimOfJob(job),
          organizationId: target.tenantId,
          enrollmentId,
          nodeId,
          result: { kind: 'skipped', reason: MOTIVO_DO_PULO },
        });
        return;
      }
    }
    const objetivoDoPasso = await objetivoLegadoDoPasso(pool, target.tenantId, target.leadId, input);
    // #3103 — A JANELA ANTI-BAN DO CANAL, ANTES DO TURNO DA IA. `runAgentTurn`
    // também adia fora da janela, mas só reagenda o job e lança
    // `JobSettledError`: o enrollment não fica sabendo, o motor lê a espera
    // como worker morto e o dead-man (~11h) mata a inscrição com
    // `action_turn_never_completed` antes da abertura. Medido em produção:
    // passo de IA enfileirado 21h com janela 9h–18h morria às 8h30. O adiamento
    // volta para o enrollment como o do texto fixo acima e o da janela própria.
    const aberturaAntiBan = await aberturaDaJanelaDeDisparo(pool, target, clock(), runLog);
    if (aberturaAntiBan !== null) {
      await rescheduleReentry(pool, {
        tenantId: target.tenantId,
        leadId: target.leadId,
        jobId: job.id,
        at: aberturaAntiBan,
        payload: job.payload,
      });
      runLog.info('passo de IA do fluxo adiado pela janela anti-ban de envio', {
        next_run_at: aberturaAntiBan.toISOString(),
      });
      await complete(pool, {
        jobId: job.id,
        jobClaim: claimOfJob(job),
        organizationId: target.tenantId,
        enrollmentId,
        nodeId,
        result: {
          kind: 'deferred',
          until: aberturaAntiBan,
          reason: 'outside_window',
          janelaRegulatoria: await janelaRegulatoriaDoCanal(pool, target.tenantId, target.channelSessionId),
        },
      });
      return;
    }
    // O card do negócio entra no turno (ver `negocio-do-followup.ts`). Lido
    // ANTES do turno porque `buildOpening` é síncrono; falha vira bloco vazio.
    const negocioBlock = await carregarBlocoDoNegocio(pool, target.tenantId, target.leadId, runLog);
    await runAgentTurn(deps, job, pool, ctx, {
      channelSessionId: target.channelSessionId,
      conversationId: target.conversationId,
      ...(input.abordagemInicialCentral ? { maxSendsPerTurn: 1, semAgendarFollowup: true, abordagemInicialCentral: true } : {}),
      historicoDoFollowup: {
        jobId: job.id,
        async registrar(fase, candidata) {
          try {
            await pool.query("select public.fn_followup_registrar_envio($1,$2,$3,$4,$5)", [
              job.organization_id,
              job.id,
              fase === "gerada" ? "followup_message_generated" : "followup_send_partial",
              `${job.id}:${job.attempts}:${candidata}`,
              { candidata },
            ]);
          } catch {
            runLog.warn("falha ao registrar a etapa de envio no dossiê", { fase });
          }
        },
      },
      buildOpening: ({ previous, leadState, context, notesIndexBlock, projeta }) => {
        const temporalBlock = buildTemporalBlock({
          now: clock(),
          contextSnapshot: input.contextSnapshot,
          lastInbound: lastInboundOf(context),
        });
        return buildFlowStepOpeningMessage(
          temporalBlock,
          ritualBlocks(previous, leadState, context, notesIndexBlock, projeta),
          negocioBlock,
          objetivoDoPasso,
          input.abordagemInicialCentral ?? false,
        );
      },
    });
    const result = await resultadoDoEnvioDoFollowup(pool,job.organization_id,job.id);
    await complete(pool, { jobId:job.id,jobClaim:claimOfJob(job), organizationId: target.tenantId, enrollmentId, nodeId, result });
    return;
  }

  if (input.purpose === 'classify') {
    const classes = input.classes ?? [];
    const fuso = await fusoDaOrganizacao(pool, target.tenantId, runLog);
    const context = await getLeadContext(pool, deps.crmCfg, { tenantId: target.tenantId, leadId: target.leadId, fuso }, {
      historyLimit: deps.knobs.historyLimit,
      maxTokens: deps.knobs.maxContextTokens,
    });
    if (!context.ok) {
      throw new Error(`turno de classificação do fluxo falhou em get_lead_context (${context.error.code})`);
    }
    const envioFechadoEm = await envioDoFluxoFechadoEm(pool, target.tenantId, enrollmentId);
    // Sem envio do fluxo antes deste nó, vale a regra de antes: a última inbound
    // que ninguém respondeu ainda.
    const resposta =
      envioFechadoEm === null
        ? lastInboundSinceLastOutbound(context.context)
        : respostaAoEnvioDoFluxo(context.context, envioFechadoEm);
    if (resposta === null) {
      // O lead ainda não respondeu ao envio do fluxo: não há o que classificar
      // AGORA, e isso não é "sem resposta". O turno não conclui o passo — o
      // enrollment segue em `waiting_reply` com a carência inteira; só deixa o
      // rastro da espera no dossiê. Quem decide daqui é o motor: a resposta que
      // chegar acorda o nó (reactivity → novo turno de classify) e a carência
      // vencida roteia `no_reply` sem LLM (`case "ai_classify"` em
      // lib/followup/node-handlers.ts). Concluir aqui com `no_reply` avançava o
      // fluxo segundos depois do envio.
      runLog.info('classificação adiada — o lead ainda não respondeu; o nó segue esperando a resposta ou a carência', {
        node_id: nodeId,
      });
      await complete(pool, { jobId: job.id, jobClaim: claimOfJob(job), organizationId: target.tenantId, enrollmentId, nodeId, result: { kind: 'awaiting_reply' } });
      return;
    }
    // O Jev lê a MESMA resposta, ao mesmo tempo, e só observa: a saída que move
    // o fluxo é sempre a da IA de sempre, e ninguém espera por ele. Vai só o que
    // o cliente digitou — resposta em mídia (transcrição, texto lido) não sai.
    const conversaDaResposta = context.context.conversation_id;
    const jev = consultarJevNoFollowup(
      pool,
      {
        organizationId: target.tenantId,
        contactId: target.leadId,
        jobId: job.id,
        conversationId: conversaDaResposta,
        mensagem: textoDoClienteNaUltimaMensagem([resposta]),
        classes,
        ...(input.hint !== undefined ? { dica: input.hint } : {}),
        idDaMensagem: () => idDaResposta(pool, target.tenantId, conversaDaResposta, resposta),
      },
      deps.jev,
    );
    const cls = await classifyFollowupReply(
      pool,
      deps.llmCfg,
      { tenantId: target.tenantId, leadId: target.leadId, jobId: job.id },
      {
        candidateText: resposta.body,
        classes,
        ...(input.hint !== undefined ? { hint: input.hint } : {}),
        ...(deps.knobs.followupAi?.model !== undefined ? { model: deps.knobs.followupAi.model } : {}),
      },
      { ...(deps.registry !== undefined ? { registry: deps.registry } : {}), log: runLog },
    ).catch((erro: unknown) => {
      // Sem a saída dela o job vai ser repetido: o Jev fica sem par agora, e a
      // repetição completa o par (`registrarFollowupDoJev`).
      jev.observar(null);
      throw erro;
    });
    // O par só leva a saída DEPOIS de ela concluir o passo: se a conclusão cair,
    // o retry classifica de novo — e pode escolher outra —, e o par tem de ser
    // com a saída que moveu o fluxo, não com a desta tentativa.
    // ponytail: a conclusão que o motor descarta calada (o nó já andou por
    // outro job) ainda observa; o par que fica é o de quem gravou primeiro.
    await complete(pool, { jobId:job.id,jobClaim:claimOfJob(job), organizationId: target.tenantId, enrollmentId, nodeId, result: { kind: 'classified', class: cls, reply_body: resposta.body } }).catch((erro: unknown) => {
      jev.observar(null);
      throw erro;
    });
    jev.observar(cls);
    return;
  }

  // 'plan_timing' — o acionamento do fluxo: planeja TODAS as esperas adaptativas
  // de uma vez. Sem esperas no payload não há o que planejar, e chamar o modelo
  // para devolver um plano vazio seria pagar por nada.
  const esperas = input.waits ?? [];
  if (esperas.length === 0) {
    throw new Error('turno de planejamento de tempo sem esperas no payload — o engine só o enfileira quando há espera adaptativa');
  }
  const context = await getLeadContext(
    pool,
    deps.crmCfg,
    { tenantId: target.tenantId, leadId: target.leadId, fuso: await fusoDaOrganizacao(pool, target.tenantId, runLog) },
    { historyLimit: deps.knobs.historyLimit, maxTokens: deps.knobs.maxContextTokens },
  );
  if (!context.ok) {
    throw new Error(`turno de planejamento de tempo do fluxo falhou em get_lead_context (${context.error.code})`);
  }
  const plano = await planFollowupTiming(
    pool,
    deps.llmCfg,
    { tenantId: target.tenantId, leadId: target.leadId, jobId: job.id },
    {
      context: context.context,
      esperas,
      ...(deps.knobs.followupAi?.model !== undefined ? { model: deps.knobs.followupAi.model } : {}),
    },
    { ...(deps.registry !== undefined ? { registry: deps.registry } : {}), log: runLog, clock },
  );
  await complete(pool, {
    jobId:job.id,jobClaim:claimOfJob(job),
    organizationId: target.tenantId,
    enrollmentId,
    nodeId,
    result: { kind: 'planned', propostas: plano.propostas, modelo: plano.modelo },
  });
}

/**
 * Payload legado de fluxo (`fixed_body`, `template_id`, `fallback_template_id`)
 * vira objetivo/fato para o agente. Nenhum corpo daqui é enviável: quem escreve
 * é o modelo no turno, e sem modelo nada sai neste passo.
 */
async function objetivoLegadoDoPasso(
  pool: pg.Pool,
  tenantId: string,
  contactId: string,
  input: {
    promptHint: string | undefined;
    mediaUrl: string | undefined;
    fixedBody: string | undefined;
    fixedVariacoes: string[] | undefined;
    fixedMediaUrl: string | undefined;
    templateId: string | undefined;
    templateValues: VariaveisDoModelo | undefined;
    fallbackTemplateId: string | undefined;
    voltaIndex: number | undefined;
    voltaTotal: number | undefined;
  },
): Promise<string | undefined> {
  const partes: string[] = [];
  if (input.promptHint?.trim()) partes.push(input.promptHint.trim());
  if (input.fixedBody?.trim()) {
    partes.push(
      'Objetivo migrado de um texto antigo do fluxo. Escreva uma mensagem nova, com suas palavras, ' +
        'preservando exatamente só links, valores, datas e fatos necessários. Não copie a redação antiga:\n' +
        interpolarVoltaDoPayload(input.fixedBody, input.voltaIndex, input.voltaTotal),
    );
  }
  const mediaUrl = input.mediaUrl ?? input.fixedMediaUrl;
  if (mediaUrl) {
    partes.push(
      `Mídia deste passo: ${mediaUrl}. Se ela fizer parte do objetivo, envie essa mídia com legenda escrita por você; ` +
        'se a ferramenta de envio não aceitar esse tipo de mídia, diga o fato essencial sem prometer anexo que não saiu.',
    );
  }
  if (input.templateId) {
    const { rows } = await pool.query<{ body: string }>(
      `select body from message_templates where organization_id = $1 and id = $2 limit 1`,
      [tenantId, input.templateId],
    );
    const body = rows[0]?.body;
    if (body?.trim()) {
      const contexto = await contextoDoContato(pool, tenantId, contactId);
      partes.push(
        'Objetivo migrado de um modelo antigo do fluxo. Escreva uma mensagem nova, com suas palavras, ' +
          'preservando exatamente só links, valores, datas e fatos necessários. Não copie a redação antiga:\n' +
          interpolarVoltaDoPayload(body, input.voltaIndex, input.voltaTotal, contexto),
      );
    } else {
      const { rows: modelos } = await pool.query<{ name: string; language: string }>(
        `select name, language from meta_templates where organization_id = $1 and id = $2 limit 1`,
        [tenantId, input.templateId],
      );
      const modelo = modelos[0];
      partes.push(
        'Objetivo migrado de um modelo aprovado antigo. Escreva com suas palavras a partir do histórico e dos fatos reais. ' +
          'Não envie modelo automaticamente. Se a janela de 24 horas estiver fechada e o modelo aprovado for indispensável, ' +
          'decida como agente e use a ferramenta própria de modelo aprovado com valores factuais.' +
          (modelo ? ` Modelo de referência: ${modelo.name} (${modelo.language}).` : ` Referência legada: ${input.templateId}.`) +
          (input.templateValues ? ` Origens de variáveis: ${JSON.stringify(input.templateValues)}.` : ''),
      );
    }
  }
  if (input.fallbackTemplateId) {
    partes.push(
      'Este passo tinha um modelo aprovado de reserva para janela fechada. Ele não sai automaticamente: ' +
        'escreva com suas palavras; se a janela estiver fechada e o modelo for indispensável, decida como agente pela ferramenta própria.',
    );
  }
  return partes.length > 0 ? partes.join('\n\n') : undefined;
}

function interpolarVoltaDoPayload(
  texto: string,
  index: number | undefined,
  total: number | undefined,
  contexto?: Record<string, unknown> | null,
): string {
  const comVolta =
    index === undefined || total === undefined
      ? texto
      : texto.replaceAll('{{volta}}', String(index)).replaceAll('{{voltas}}', String(total));
  return contexto ? renderizarTextoDeFollowup(comVolta, contexto) : comVolta;
}

/**
 * O canal desta conversa impõe a janela de 24 h? Lido do PROVEDOR (capability),
 * nunca do nome do canal, e só quando um adiamento está sendo registrado.
 *
 * O dado serve ao dossiê: `action_deferred` daqui carrega `janela_regulatoria`
 * junto com o motivo, para a linha do tempo não anunciar a janela da Meta numa
 * conexão por QR — que é o defeito medido na #4913. Falha de leitura responde
 * `false`: o adiamento já está decidido, e o erro não pode derrubá-lo.
 */
async function janelaRegulatoriaDoCanal(
  pool: pg.Pool,
  tenantId: string,
  channelSessionId: string | null | undefined,
): Promise<boolean> {
  if (!channelSessionId) return false;
  try {
    const { rows } = await pool.query<{ provider: string | null }>(
      `select provider from channel_sessions where organization_id = $1 and id = $2 limit 1`,
      [tenantId, channelSessionId],
    );
    return aJanelaRegulatoriaSeAplica(rows[0]?.provider);
  } catch {
    return false;
  }
}

/**
 * Próxima abertura da janela de DISPARO do canal quando ela está fechada agora;
 * `null` quando o envio pode sair. É a mesma régua de `runAgentTurn` para a
 * retomada (`janelaDeEnvioAberta(agora, knobs, false)`), lida antes do turno
 * para que o adiamento volte ao enrollment (#3103).
 */
async function aberturaDaJanelaDeDisparo(
  pool: pg.Pool,
  target: ReentrySendTarget,
  agora: Date,
  log: Parameters<typeof loadChannelKnobs>[3],
): Promise<Date | null> {
  const { knobs } = await loadChannelKnobs(pool, target.tenantId, target.channelSessionId, log);
  if (janelaDeEnvioAberta(agora, knobs, false)) return null;
  return proximaAberturaDaJanela(agora, knobs, false);
}

/**
 * Re-agenda a re-entrada para `at` (próxima janela válida) num cron_job 'at' one-shot
 * (F3-01), reusando o payload de origem (mantém mode='template'). IDEMPOTENTE por job
 * de origem: dois runs do MESMO job (retry pós-crash) criam UM só cron. staggerWindowMs
 * 0 de propósito — o jitter anti-ban já está embutido em `at` (nextAllowedAt do gate),
 * não é um número novo escondido.
 * ponytail: check-then-insert é seguro porque o followup_turn de um lead roda numa lane
 * serializada (F2-03) e o retry é sequencial; se um dia rodar concorrente por lead, vira
 * unique index parcial em (tenant_id, lead_id, payload->>'reschedule_of').
 */
async function rescheduleReentry(
  pool: pg.Pool,
  input: { tenantId: string; leadId: string; jobId: string; at: Date; payload: Record<string, unknown> },
): Promise<void> {
  const { rowCount } = await pool.query(
    `select 1 from cron_jobs
     where organization_id = $1 and contact_id = $2 and payload->>'reschedule_of' = $3`,
    [input.tenantId, input.leadId, input.jobId],
  );
  if (rowCount !== null && rowCount > 0) {
    return; // já re-agendado para este job (idempotência)
  }
  await scheduleCronJob(pool, input.tenantId, {
    leadId: input.leadId,
    spec: { kind: 'at', at: input.at },
    jobKind: 'followup_turn',
    payload: { ...input.payload, reschedule_of: input.jobId },
    staggerWindowMs: 0,
  });
}
