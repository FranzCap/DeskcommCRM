/**
 * ESCADA DE LIMITES DE ENVIO — avaliação (peça 8).
 *
 * Mede a saúde do número no banco, aplica subida/descida e mantém o
 * `daily_limit` da campanha igual ao teto do passo. O tick NÃO muda: ele já
 * respeita o `daily_limit` da campanha (`tetoDiarioAtingido`, rewire PR #12)
 * — a escada é o controlador que decide qual é esse limite, por tenant.
 *
 * Por que a escada escreve no `daily_limit` em vez de criar um segundo teto
 * no tick: o teto já vale na fila; um segundo número para o tick consultar
 * seria um segundo lugar para divergir. A subida/descida escreve o novo
 * teto na campanha (com a regra de quem é dono do valor, abaixo) e registra
 * o evento — o envio continua lendo um só número.
 *
 * REGRA DE QUEM É DONO DO VALOR (`escreverTetoNaCampanha`): a escada só
 * SOBE o `daily_limit` quando o valor atual é o que ela mesma aplicou
 * (o operador não mexeu). Se o operador mudou o valor: acima do teto do
 * passo, a escada traz de volta para o teto (fail-closed — nunca acima do
 * passo); abaixo do teto, o valor menor vale e a escada não sobe por cima
 * dele (a escolha conservadora do operador fica, e a divergência vai para
 * o evento). O passo fixado manualmente desliga tudo isto: a decisão do
 * dono sobrepõe a escada, sem clamp e sem avaliação.
 *
 * Fontes medidas (todas já existem no banco):
 * - enviados/falhas: `prospecting_queue_items` (`sent`/`sent_at`) e
 *   `prospecting_queue_events` (`failed` com `falha_de_entrega: true` —
 *   o marcador que o ramo de falha do canal grava; falha de validação
 *   também marca o item `failed`, mas não é saúde do número);
 * - STOPs: `contacts` com `blocked_reason = 'stop_keyword'` (`pos-entrada.ts`);
 * - respostas: `conversations.last_inbound_at`;
 * - sessão: `channel_sessions.status` + `last_status_change_at`;
 * - idade do número: `channel_knobs.number_activated_at` (mesma fonte do
 *   `loadChannelKnobs`); sem linha, idade 0 (o mais conservador).
 *
 * Limite conhecido: não há histórico de status da sessão — "a sessão caiu
 * nesse dia" é aproximado por "a sessão está fora do ar na hora da
 * avaliação". Um dia avaliado com a sessão fora do ar é DESCARTADO (não
 * conta como saudável nem como ruim), que é o sentido seguro do erro.
 */
import type pg from "pg";
import { randomUUID } from "node:crypto";
import { logger } from "@/lib/logger";
import {
  LIMIARES_DA_ESCADA,
  avaliarDescida,
  avaliarSubida,
  classificarDia,
  dataDeSaoPaulo,
  diaDaSemana,
  somarDias,
  somarDiasDeEnvio,
  taxaFalhaDoDia,
  tetoEfetivoDoPasso,
  type PassoDaEscada,
  type SaudeDoDia,
} from "./escada-limites";

/** Uma linha de `prospecting_escada` (o estado da escada de um tenant). */
export interface LinhaDaEscada {
  organization_id: string;
  tenant_id: number;
  passo: number;
  teto_aplicado: number;
  teto_direito_adquirido: number | null;
  dias_saudaveis: number;
  dias_medidos: number;
  dias_no_teto: number;
  respostas_no_passo: number;
  enviados_no_passo: number;
  taxa_resposta_passo_anterior: number | null;
  entrou_no_passo_em: string;
  trava_subida_ate: string | null;
  fixado_manualmente: boolean;
  ultima_avaliacao_em: string | null;
}

/** O vínculo fila do tenant: de `webhook_sources` (fonte de fila da org). */
export interface FonteDeFila {
  tenantId: number;
  campaignId: string | null;
  channelSessionId: string | null;
}

export interface ResumoDaAvaliacao {
  avaliada: boolean;
  motivo?: string;
  tenantId?: number;
  passo?: number;
  teto?: number;
  acao?: "subida" | "descida" | "descida_backstop" | "clamp" | "nenhuma";
  detalhe?: Record<string, unknown>;
}

type PoolQuery = Pick<pg.Pool, "query">;

/** Início/fim de um dia em America/Sao_Paulo, como fragmentos SQL com `$n` = a data. */
function inicioDoDiaSql(param: string): string {
  return `((${param}::date)::timestamp AT TIME ZONE 'America/Sao_Paulo')`;
}
function fimDoDiaSql(param: string): string {
  return `(${inicioDoDiaSql(param)} + interval '1 day')`;
}

/**
 * O vínculo de fila da org — tenant, campanha e sessão. Sem fonte, a org não
 * é um tenant FraLib e a escada não tem nada a avaliar aqui.
 */
export async function resolverFonteDeFila(
  pool: PoolQuery,
  organizationId: string,
): Promise<FonteDeFila | null> {
  const { rows } = await pool.query<{
    fila_b2b_tenant_id: number | null;
    fila_b2b_campaign_id: string | null;
    fila_b2b_channel_session_id: string | null;
  }>(
    `SELECT fila_b2b_tenant_id, fila_b2b_campaign_id, fila_b2b_channel_session_id
       FROM public.webhook_sources
      WHERE organization_id = $1 AND fila_b2b_tenant_id IS NOT NULL
      ORDER BY created_at ASC
      LIMIT 1`,
    [organizationId],
  );
  const row = rows?.[0];
  if (!row || row.fila_b2b_tenant_id === null) return null;
  return {
    tenantId: row.fila_b2b_tenant_id,
    campaignId: row.fila_b2b_campaign_id,
    channelSessionId: row.fila_b2b_channel_session_id,
  };
}

export async function carregarEstadoDaEscada(
  pool: PoolQuery,
  organizationId: string,
  tenantId: number,
): Promise<LinhaDaEscada | null> {
  const { rows } = await pool.query<LinhaDaEscada>(
    `SELECT organization_id, tenant_id, passo, teto_aplicado, teto_direito_adquirido,
            dias_saudaveis, dias_medidos, dias_no_teto, respostas_no_passo, enviados_no_passo,
            taxa_resposta_passo_anterior, entrou_no_passo_em::text, trava_subida_ate::text,
            fixado_manualmente, ultima_avaliacao_em::text
       FROM public.prospecting_escada
      WHERE organization_id = $1 AND tenant_id = $2`,
    [organizationId, tenantId],
  );
  return rows?.[0] ?? null;
}

/** Sessão do canal: status agora + quando mudou + idade do número. */
export async function lerSessaoDaFila(
  pool: PoolQuery,
  organizationId: string,
  channelSessionId: string | null,
): Promise<{
  status: string | null;
  lastStatusChangeAt: Date | null;
  numberActivatedAt: Date | null;
}> {
  if (!channelSessionId) {
    return { status: null, lastStatusChangeAt: null, numberActivatedAt: null };
  }
  const [sessao, idade] = await Promise.all([
    pool.query<{ status: string | null; last_status_change_at: string | null }>(
      `SELECT status, last_status_change_at::text
         FROM public.channel_sessions
        WHERE organization_id = $1 AND id = $2 AND archived_at IS NULL`,
      [organizationId, channelSessionId],
    ),
    pool.query<{ number_activated_at: string | null }>(
      `SELECT k.number_activated_at::text
         FROM public.organizations o
         LEFT JOIN public.channel_knobs k
           ON k.organization_id = o.id AND k.channel_session_id = $2
        WHERE o.id = $1`,
      [organizationId, channelSessionId],
    ),
  ]);
  const s = sessao.rows?.[0];
  const i = idade.rows?.[0];
  return {
    status: s?.status ?? null,
    lastStatusChangeAt: s?.last_status_change_at ? new Date(s.last_status_change_at) : null,
    numberActivatedAt: i?.number_activated_at ? new Date(i.number_activated_at) : null,
  };
}

/** Idade do número em dias (`null` sem `number_activated_at` → idade 0 na subida). */
export function idadeDoNumeroDias(numberActivatedAt: Date | null, agora: Date): number | null {
  if (!numberActivatedAt) return null;
  const dias = Math.floor((agora.getTime() - numberActivatedAt.getTime()) / 86_400_000);
  return dias < 0 ? 0 : dias;
}

/**
 * Sessão restrita (gatilho de descida ao passo 0): FAILED, ou STOPPED /
 * SCAN_QR_CODE há mais de 30 min — o mesmo teto que pausa a campanha por
 * reconexão além do limite (`TETO_DO_ADIAMENTO_MS`, worker). STARTING é
 * transitório e não desce ninguém.
 */
export function sessaoRestrita(
  status: string | null,
  lastStatusChangeAt: Date | null,
  agora: Date,
): boolean {
  if (status === "FAILED") return true;
  if (
    (status === "STOPPED" || status === "SCAN_QR_CODE") &&
    lastStatusChangeAt !== null &&
    agora.getTime() - lastStatusChangeAt.getTime() >= 30 * 60_000
  ) {
    return true;
  }
  return false;
}

/** STOPs de um tenant num intervalo de dias (SP): `contacts` bloqueados por STOP. */
async function contarStops(
  pool: PoolQuery,
  organizationId: string,
  diaInicio: string,
  diaFimExclusivo: string,
): Promise<number> {
  const { rows } = await pool.query<{ total: number }>(
    `SELECT count(*)::int AS total
       FROM public.contacts
      WHERE organization_id = $1 AND blocked_reason = 'stop_keyword'
        AND blocked_at >= ${inicioDoDiaSql("$2")}
        AND blocked_at < ${inicioDoDiaSql("$3")}`,
    [organizationId, diaInicio, diaFimExclusivo],
  );
  return rows?.[0]?.total ?? 0;
}

/** Respostas recebidas num dia (SP): conversas com `last_inbound_at` no dia. */
async function contarRespostas(
  pool: PoolQuery,
  organizationId: string,
  dia: string,
  ateAgora: boolean,
): Promise<number> {
  const fim = ateAgora ? "now()" : fimDoDiaSql("$2");
  const { rows } = await pool.query<{ total: number }>(
    `SELECT count(*)::int AS total
       FROM public.conversations
      WHERE organization_id = $1
        AND last_inbound_at >= ${inicioDoDiaSql("$2")}
        AND last_inbound_at < ${fim}`,
    [organizationId, dia],
  );
  return rows?.[0]?.total ?? 0;
}

/**
 * Saúde de um dia (SP) de um tenant. `ateAgora` mede o dia de hoje até
 * `now()` (descida intradiária); sem ele, o dia inteiro (avaliação diária).
 * `sessaoForaDoAr` é o status da sessão NA HORA da avaliação — sem histórico
 * de status, é a única aproximação disponível (ver o cabeçalho).
 */
export async function medirSaudeDoDia(
  pool: PoolQuery,
  organizationId: string,
  tenantId: number,
  dia: string,
  opcoes: { ateAgora?: boolean; sessaoForaDoAr?: boolean; tetoDoDia?: number } = {},
): Promise<SaudeDoDia> {
  const ateAgora = opcoes.ateAgora ?? false;
  const fim = ateAgora ? "now()" : fimDoDiaSql("$3");
  const stopsRes = ateAgora
    ? await pool.query<{ total: number }>(
        `SELECT count(*)::int AS total
           FROM public.contacts
          WHERE organization_id = $1 AND blocked_reason = 'stop_keyword'
            AND blocked_at >= ${inicioDoDiaSql("$2")}
            AND blocked_at < now()`,
        [organizationId, dia],
      )
    : { rows: [{ total: await contarStops(pool, organizationId, dia, somarDias(dia, 1)) }] };
  const [enviadosRes, falhasRes, respostasRes] = await Promise.all([
    pool.query<{ total: number }>(
      `SELECT count(*)::int AS total
         FROM public.prospecting_queue_items
        WHERE organization_id = $1 AND tenant_id = $2 AND status = 'sent'
          AND sent_at >= ${inicioDoDiaSql("$3")}
          AND sent_at < ${fim}`,
      [organizationId, tenantId, dia],
    ),
    pool.query<{ total: number }>(
      `SELECT count(DISTINCT e.queue_item_id)::int AS total
         FROM public.prospecting_queue_events e
         JOIN public.prospecting_queue_items q ON q.id = e.queue_item_id
        WHERE e.organization_id = $1 AND q.tenant_id = $2
          AND e.event_type = 'failed' AND e.payload->>'falha_de_entrega' = 'true'
          AND e.created_at >= ${inicioDoDiaSql("$3")}
          AND e.created_at < ${fim}`,
      [organizationId, tenantId, dia],
    ),
    contarRespostas(pool, organizationId, dia, ateAgora),
  ]);
  const enviados = enviadosRes.rows?.[0]?.total ?? 0;
  const falhasEntrega = falhasRes.rows?.[0]?.total ?? 0;
  const stops = stopsRes.rows?.[0]?.total ?? 0;
  const respostas = respostasRes ?? 0;
  const teto = opcoes.tetoDoDia ?? 0;
  return {
    dia,
    enviados,
    falhasEntrega,
    stops,
    respostas,
    tetoAtingido: teto > 0 && enviados >= teto,
    sessaoCaiu: opcoes.sessaoForaDoAr ?? false,
    semMedicao: false,
  };
}

/** Há itens pendentes na fila do tenant (demanda). */
async function temBacklog(pool: PoolQuery, organizationId: string, tenantId: number): Promise<boolean> {
  const { rows } = await pool.query<{ tem: boolean }>(
    `SELECT EXISTS(
       SELECT 1 FROM public.prospecting_queue_items
        WHERE organization_id = $1 AND tenant_id = $2 AND status = 'pending'
     ) AS tem`,
    [organizationId, tenantId],
  );
  return rows?.[0]?.tem ?? false;
}

async function contarDescidasRecentes(
  pool: PoolQuery,
  organizationId: string,
  tenantId: number,
): Promise<number> {
  const { rows } = await pool.query<{ total: number }>(
    `SELECT count(*)::int AS total
       FROM public.prospecting_escada_eventos
      WHERE organization_id = $1 AND tenant_id = $2 AND tipo = 'descida'
        AND created_at >= now() - interval '30 days'`,
    [organizationId, tenantId],
  );
  return rows?.[0]?.total ?? 0;
}

async function houveDescidaHoje(
  pool: PoolQuery,
  organizationId: string,
  tenantId: number,
  hojeSP: string,
): Promise<boolean> {
  const { rows } = await pool.query<{ tem: boolean }>(
    `SELECT EXISTS(
       SELECT 1 FROM public.prospecting_escada_eventos
        WHERE organization_id = $1 AND tenant_id = $2 AND tipo = 'descida'
          AND created_at >= ${inicioDoDiaSql("$3")}
     ) AS tem`,
    [organizationId, tenantId, hojeSP],
  );
  return rows?.[0]?.tem ?? false;
}

// ---------------------------------------------------------------------------
// Escrita do teto (a escada é dona do `daily_limit` da campanha)
// ---------------------------------------------------------------------------

/**
 * Escreve o teto-alvo no `daily_limit` da campanha, pela regra de quem é
 * dono do valor (ver o cabeçalho). Roda dentro da transação de quem chama,
 * com a linha da campanha travada (`FOR UPDATE`).
 *
 * Devolve o valor que ficou valendo na campanha, o anterior e se houve
 * divergência com o operador (para o evento).
 */
async function escreverTetoNaCampanha(
  client: pg.PoolClient,
  organizationId: string,
  campaignId: string,
  tetoAlvo: number,
  tetoAnteriorAplicado: number,
): Promise<{ aplicado: number; anterior: number | null; divergente: boolean }> {
  const cur = await client.query<{ daily_limit: string | null }>(
    `SELECT config->>'daily_limit' AS daily_limit
       FROM public.prospecting_campaigns
      WHERE organization_id = $1 AND id = $2
      FOR UPDATE`,
    [organizationId, campaignId],
  );
  const bruto = cur.rows?.[0]?.daily_limit;
  // Sem chave, o tick usa 10 (o default do schema) — é esse o valor que vale.
  const numero = bruto === null || bruto === undefined ? 10 : Number(bruto);
  const anterior = Number.isFinite(numero) ? Math.floor(numero) : 10;
  let aplicado = anterior;
  let divergente = false;
  if (anterior === tetoAnteriorAplicado) {
    // A escada é dona do valor: escreve o teto novo.
    aplicado = tetoAlvo;
  } else if (anterior > tetoAlvo) {
    // O operador subiu acima do teto do passo: traz de volta (fail-closed).
    aplicado = tetoAlvo;
    divergente = true;
  } else {
    // O operador baixou: o valor menor vale, a escada não sobe por cima.
    divergente = true;
  }
  if (aplicado !== anterior) {
    await client.query(
      `UPDATE public.prospecting_campaigns
          SET config = coalesce(config, '{}'::jsonb) || jsonb_build_object('daily_limit', $3::int),
              updated_at = now()
        WHERE organization_id = $1 AND id = $2`,
      [organizationId, campaignId, aplicado],
    );
  }
  return { aplicado, anterior, divergente };
}

async function registrarEventoDaEscada(
  client: pg.PoolClient,
  organizationId: string,
  tenantId: number,
  tipo: "subida" | "descida" | "clamp" | "fixacao_manual",
  dePasso: number | null,
  paraPasso: number | null,
  deTeto: number | null,
  paraTeto: number | null,
  motivo: string,
  checagens: Record<string, unknown>,
  requestId: string,
): Promise<void> {
  await client.query(
    `INSERT INTO public.prospecting_escada_eventos
       (organization_id, tenant_id, tipo, de_passo, para_passo, de_teto, para_teto, motivo, checagens, request_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)`,
    [
      organizationId,
      tenantId,
      tipo,
      dePasso,
      paraPasso,
      deTeto,
      paraTeto,
      motivo,
      JSON.stringify(checagens),
      requestId,
    ],
  );
}

/** Troca de passo com tudo que ela implica: linha da escada, campanha, evento. */
async function aplicarTrocaDePasso(
  pool: pg.Pool,
  args: {
    organizationId: string;
    tenantId: number;
    campaignId: string | null;
    linha: LinhaDaEscada;
    paraPasso: PassoDaEscada;
    paraTeto: number;
    travaSubidaAte: string | null;
    taxaRespostaPassoAnterior: number | null;
    tipo: "subida" | "descida";
    motivo: string;
    checagens: Record<string, unknown>;
    hojeSP: string;
    requestId: string;
  },
): Promise<{ aplicada: boolean; tetoCampanha: number; divergente: boolean }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // A troca só vale se o passo ainda é o que a avaliação viu: outra
    // avaliação concorrente já moveu, esta aborta sem escrever nada.
    const travada = await client.query(
      `UPDATE public.prospecting_escada
          SET passo = $3, teto_aplicado = $4,
              dias_saudaveis = 0, dias_medidos = 0, dias_no_teto = 0,
              respostas_no_passo = 0, enviados_no_passo = 0,
              taxa_resposta_passo_anterior = $5,
              entrou_no_passo_em = $6::date, trava_subida_ate = $7::date,
              updated_at = now()
        WHERE organization_id = $1 AND tenant_id = $2 AND passo = $8
        RETURNING passo`,
      [
        args.organizationId,
        args.tenantId,
        args.paraPasso,
        args.paraTeto,
        args.taxaRespostaPassoAnterior,
        args.hojeSP,
        args.travaSubidaAte,
        args.linha.passo,
      ],
    );
    if ((travada.rowCount ?? 0) === 0) {
      await client.query("ROLLBACK");
      return { aplicada: false, tetoCampanha: args.linha.teto_aplicado, divergente: false };
    }
    let tetoCampanha = args.linha.teto_aplicado;
    let divergente = false;
    if (args.campaignId) {
      const escrito = await escreverTetoNaCampanha(
        client,
        args.organizationId,
        args.campaignId,
        args.paraTeto,
        args.linha.teto_aplicado,
      );
      tetoCampanha = escrito.aplicado;
      divergente = escrito.divergente;
    }
    await registrarEventoDaEscada(
      client,
      args.organizationId,
      args.tenantId,
      args.tipo,
      args.linha.passo,
      args.paraPasso,
      args.linha.teto_aplicado,
      args.paraTeto,
      args.motivo,
      {
        ...args.checagens,
        teto_campanha_anterior: args.linha.teto_aplicado,
        teto_campanha_aplicado: tetoCampanha,
        ...(divergente ? { teto_divergente_do_operador: true } : {}),
      },
      args.requestId,
    );
    await client.query("COMMIT");
    return { aplicada: true, tetoCampanha, divergente };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// O orquestrador — chamado pelo tick, uma vez por org por rodada
// ---------------------------------------------------------------------------

/**
 * Avalia a escada de um tenant no tick. Não lança para o chamador: falha de
 * leitura vira "não avaliada" com warn — a avaliação nunca derruba o envio.
 *
 * Ordem, numa rodada:
 *   1. sem fonte de fila / sem linha da escada / passo fixado → nada feito;
 *   2. clamp (todo tick): campanha acima do teto do passo volta ao teto;
 *   3. descida intradiária (hoje, até agora): gatilho de saúde ou sessão
 *      restrita desce na hora (no máximo 1 descida por dia);
 *   4. avaliação diária (1×/dia): cada dia de envio desde a última
 *      avaliação é classificado; dia ruim desce (backstop); depois, subida
 *      se todas as checagens passarem.
 */
export async function avaliarEscadaDaOrganizacao(
  pool: pg.Pool,
  organizationId: string,
  agora: Date = new Date(),
  requestId: string = randomUUID(),
): Promise<ResumoDaAvaliacao> {
  const hojeSP = dataDeSaoPaulo(agora);
  try {
    const fonte = await resolverFonteDeFila(pool, organizationId);
    if (!fonte) return { avaliada: false, motivo: "sem_fonte_de_fila" };
    const linha = await carregarEstadoDaEscada(pool, organizationId, fonte.tenantId);
    if (!linha) return { avaliada: false, motivo: "sem_estado_da_escada", tenantId: fonte.tenantId };
    if (linha.fixado_manualmente) {
      return { avaliada: false, motivo: "passo_fixado_manualmente", tenantId: fonte.tenantId };
    }
    const teto = tetoEfetivoDoPasso(linha.passo, linha.teto_direito_adquirido);
    const sessao = await lerSessaoDaFila(pool, organizationId, fonte.channelSessionId);
    const idadeDias = idadeDoNumeroDias(sessao.numberActivatedAt, agora);
    const sessaoForaDoAr = sessao.status !== "WORKING";

    // 2. CLAMP — todo tick: o `daily_limit` da campanha nunca fica acima do
    // teto do passo (o operador pode ter subido via sync ou tela). O clamp
    // não interrompe o resto da avaliação — a saúde do dia ainda é medida.
    let clampAplicado: { anterior: number | null } | null = null;
    if (fonte.campaignId) {
      const clamp = await clampTetoDaCampanha(
        pool,
        organizationId,
        fonte.campaignId,
        linha,
        teto,
        requestId,
      );
      if (clamp.aplicado) {
        clampAplicado = { anterior: clamp.anterior };
        logger.warn("[escada] teto da campanha acima do passo; trazido de volta", {
          organization_id: organizationId,
          tenant_id: fonte.tenantId,
          passo: linha.passo,
          teto_do_passo: teto,
          teto_campanha_anterior: clamp.anterior,
        });
      }
    }

    // 3. DESCIDA INTRADIÁRIA — hoje até agora. No máximo 1 descida por dia:
    // o mesmo dia ruim não conta duas vezes (a 2ª descida em 30 dias é a que
    // volta ao passo 0 — e ela precisa ser um SEGUNDO dia ruim, não o mesmo).
    if (!(await houveDescidaHoje(pool, organizationId, fonte.tenantId, hojeSP))) {
      const saudeHoje = await medirSaudeDoDia(pool, organizationId, fonte.tenantId, hojeSP, {
        ateAgora: true,
        sessaoForaDoAr,
        tetoDoDia: teto,
      });
      const stopsSemana = await contarStops(
        pool,
        organizationId,
        somarDias(hojeSP, -6),
        somarDias(hojeSP, 1),
      );
      const descidas30d = await contarDescidasRecentes(pool, organizationId, fonte.tenantId);
      const decisao = avaliarDescida({
        taxaFalhaHoje: taxaFalhaDoDia(saudeHoje),
        stopsHoje: saudeHoje.stops,
        stopsNaSemana: stopsSemana,
        sessaoRestrita: sessaoRestrita(sessao.status, sessao.lastStatusChangeAt, agora),
        descidasUltimos30Dias: descidas30d,
      });
      if (decisao.descer && decisao.motivo) {
        const paraPasso = (decisao.paraPassoZero
          ? 0
          : Math.max(0, linha.passo - 1)) as PassoDaEscada;
        const paraTeto = tetoEfetivoDoPasso(paraPasso, linha.teto_direito_adquirido);
        const trava = somarDiasDeEnvio(
          hojeSP,
          decisao.paraPassoZero
            ? LIMIARES_DA_ESCADA.diasDeTravaAposDuasDescidas
            : LIMIARES_DA_ESCADA.diasDeTravaAposDescida,
        );
        const troca = await aplicarTrocaDePasso(pool, {
          organizationId,
          tenantId: fonte.tenantId,
          campaignId: fonte.campaignId,
          linha,
          paraPasso,
          paraTeto,
          travaSubidaAte: trava,
          taxaRespostaPassoAnterior: linha.taxa_resposta_passo_anterior,
          tipo: "descida",
          motivo: decisao.motivo,
          checagens: {
            enviados_hoje: saudeHoje.enviados,
            falhas_entrega_hoje: saudeHoje.falhasEntrega,
            taxa_falha_hoje: taxaFalhaDoDia(saudeHoje),
            stops_hoje: saudeHoje.stops,
            stops_na_semana: stopsSemana,
            descidas_ultimos_30_dias: descidas30d,
            sessao: sessao.status,
          },
          hojeSP,
          requestId,
        });
        if (!troca.aplicada) {
          // Outra avaliação moveu o passo entre a leitura e a escrita: nada
          // foi escrito; a próxima rodada reavalia com o passo novo.
          logger.warn("[escada] descida abortada — passo mudou entre leitura e escrita", {
            organization_id: organizationId,
            tenant_id: fonte.tenantId,
            motivo: decisao.motivo,
          });
          return {
            avaliada: true,
            tenantId: fonte.tenantId,
            passo: linha.passo,
            teto,
            acao: "nenhuma",
            detalhe: { motivo: "passo_mudou_entre_leitura_e_escrita" },
          };
        }
        // A descida é registrada E avisada ao dono (mesmo canal dos avisos
        // de hoje — o loop de operação lê `prospecting_escada_eventos` e
        // envia o WhatsApp; ver IMPLEMENTACAO-PRONTA.md).
        logger.warn("[escada] descida aplicada — avisar o dono", {
          organization_id: organizationId,
          tenant_id: fonte.tenantId,
          motivo: decisao.motivo,
          de_passo: linha.passo,
          para_passo: paraPasso,
          de_teto: teto,
          para_teto: paraTeto,
          trava_subida_ate: trava,
        });
        return {
          avaliada: true,
          tenantId: fonte.tenantId,
          passo: paraPasso,
          teto: paraTeto,
          acao: "descida",
          detalhe: { motivo: decisao.motivo, trava_subida_ate: trava },
        };
      }
    }

    // 4. AVALIAÇÃO DIÁRIA — 1×/dia: classifica cada dia de envio desde a
    // última avaliação (ontem para trás; hoje ainda não fechou).
    const ontemSP = somarDias(hojeSP, -1);
    if (linha.ultima_avaliacao_em && linha.ultima_avaliacao_em >= hojeSP) {
      return {
        avaliada: true,
        tenantId: fonte.tenantId,
        passo: linha.passo,
        teto,
        acao: clampAplicado ? "clamp" : "nenhuma",
        detalhe: clampAplicado ? { teto_campanha_anterior: clampAplicado.anterior } : undefined,
      };
    }
    let cursor = linha.ultima_avaliacao_em
      ? somarDias(linha.ultima_avaliacao_em, 1)
      : linha.entrou_no_passo_em;
    if (cursor < linha.entrou_no_passo_em) cursor = linha.entrou_no_passo_em;
    let diasSaudaveis = linha.dias_saudaveis;
    let diasMedidos = linha.dias_medidos;
    let diasNoTeto = linha.dias_no_teto;
    let respostasNoPasso = linha.respostas_no_passo;
    let enviadosNoPasso = linha.enviados_no_passo;
    let diasAvaliados = 0;
    while (cursor <= ontemSP && diasAvaliados < 14) {
      if (diaDaSemana(cursor) === 0) {
        cursor = somarDias(cursor, 1);
        continue; // domingo não conta para subir nem para descer
      }
      diasAvaliados++;
      const saude = await medirSaudeDoDia(pool, organizationId, fonte.tenantId, cursor, {
        sessaoForaDoAr,
        tetoDoDia: teto,
      });
      const classe = classificarDia(saude);
      if (classe === "ruim") {
        // Backstop: o dia ruim que o tick do dia não pegou (tick fora do ar)
        // desce aqui, com os sinais daquele dia.
        const stopsSemana = await contarStops(
          pool,
          organizationId,
          somarDias(cursor, -6),
          somarDias(cursor, 1),
        );
        const descidas30d = await contarDescidasRecentes(pool, organizationId, fonte.tenantId);
        const decisao = avaliarDescida({
          taxaFalhaHoje: taxaFalhaDoDia(saude),
          stopsHoje: saude.stops,
          stopsNaSemana: stopsSemana,
          sessaoRestrita: false,
          descidasUltimos30Dias: descidas30d,
        });
        if (decisao.descer && decisao.motivo) {
          const paraPasso = (decisao.paraPassoZero
            ? 0
            : Math.max(0, linha.passo - 1)) as PassoDaEscada;
          const paraTeto = tetoEfetivoDoPasso(paraPasso, linha.teto_direito_adquirido);
          const trava = somarDiasDeEnvio(
            hojeSP,
            decisao.paraPassoZero
              ? LIMIARES_DA_ESCADA.diasDeTravaAposDuasDescidas
              : LIMIARES_DA_ESCADA.diasDeTravaAposDescida,
          );
          const trocaBackstop = await aplicarTrocaDePasso(pool, {
            organizationId,
            tenantId: fonte.tenantId,
            campaignId: fonte.campaignId,
            linha,
            paraPasso,
            paraTeto,
            travaSubidaAte: trava,
            taxaRespostaPassoAnterior: linha.taxa_resposta_passo_anterior,
            tipo: "descida",
            motivo: decisao.motivo,
            checagens: {
              dia: cursor,
              backstop: true,
              enviados_no_dia: saude.enviados,
              falhas_entrega_no_dia: saude.falhasEntrega,
              taxa_falha_no_dia: taxaFalhaDoDia(saude),
              stops_no_dia: saude.stops,
              stops_na_semana: stopsSemana,
              descidas_ultimos_30_dias: descidas30d,
            },
            hojeSP,
            requestId,
          });
          await marcarAvaliacaoAte(pool, organizationId, fonte.tenantId, ontemSP);
          if (!trocaBackstop.aplicada) {
            logger.warn("[escada] descida (backstop) abortada — passo mudou entre leitura e escrita", {
              organization_id: organizationId,
              tenant_id: fonte.tenantId,
              motivo: decisao.motivo,
              dia: cursor,
            });
            return {
              avaliada: true,
              tenantId: fonte.tenantId,
              passo: linha.passo,
              teto,
              acao: "nenhuma",
              detalhe: { motivo: "passo_mudou_entre_leitura_e_escrita" },
            };
          }
          logger.warn("[escada] descida aplicada (backstop da avaliação diária) — avisar o dono", {
            organization_id: organizationId,
            tenant_id: fonte.tenantId,
            motivo: decisao.motivo,
            dia: cursor,
            de_passo: linha.passo,
            para_passo: paraPasso,
          });
          return {
            avaliada: true,
            tenantId: fonte.tenantId,
            passo: paraPasso,
            teto: paraTeto,
            acao: "descida_backstop",
            detalhe: { motivo: decisao.motivo, dia: cursor },
          };
        }
        // "ruim" sem gatilho de descida não existe (a classificação só chama
        // de ruim o que desce) — defesa: zera os dias saudáveis e segue.
        diasSaudaveis = 0;
      } else if (classe === "saudavel") {
        diasSaudaveis++;
        diasMedidos++;
        if (saude.tetoAtingido) diasNoTeto++;
        respostasNoPasso += saude.respostas;
        enviadosNoPasso += saude.enviados;
      } else if (classe === "neutro") {
        diasSaudaveis = 0;
        diasMedidos++;
        if (saude.tetoAtingido) diasNoTeto++;
        respostasNoPasso += saude.respostas;
        enviadosNoPasso += saude.enviados;
      }
      // "descartado": o dia não entra em contador nenhum (§4.3).
      cursor = somarDias(cursor, 1);
    }

    // Persiste os contadores e o carimbo da avaliação antes de decidir a subida.
    await persistirContadores(pool, organizationId, fonte.tenantId, {
      diasSaudaveis,
      diasMedidos,
      diasNoTeto,
      respostasNoPasso,
      enviadosNoPasso,
      ultimaAvaliacaoEm: ontemSP,
    });

    const taxaAtual = enviadosNoPasso > 0 ? respostasNoPasso / enviadosNoPasso : null;
    const backlog = await temBacklog(pool, organizationId, fonte.tenantId);
    const subida = avaliarSubida(
      {
        passo: linha.passo as PassoDaEscada,
        diasSaudaveis,
        diasMedidos,
        diasNoTeto,
        idadeDias,
        travaSubidaAte: linha.trava_subida_ate,
        travadoManual: false,
        taxaRespostaPassoAtual: taxaAtual,
        taxaRespostaPassoAnterior: linha.taxa_resposta_passo_anterior,
        backlog,
        enviadosNoPasso,
      },
      hojeSP,
    );
    if (!subida.pode) {
      return {
        avaliada: true,
        tenantId: fonte.tenantId,
        passo: linha.passo,
        teto,
        acao: clampAplicado ? "clamp" : "nenhuma",
        detalhe: {
          motivos_sem_subida: subida.motivos,
          ...(clampAplicado ? { teto_campanha_anterior: clampAplicado.anterior } : {}),
        },
      };
    }
    const paraPasso = (linha.passo + 1) as PassoDaEscada;
    const paraTeto = tetoEfetivoDoPasso(paraPasso, linha.teto_direito_adquirido);
    const trocaSubida = await aplicarTrocaDePasso(pool, {
      organizationId,
      tenantId: fonte.tenantId,
      campaignId: fonte.campaignId,
      linha,
      paraPasso,
      paraTeto,
      travaSubidaAte: null,
      taxaRespostaPassoAnterior: taxaAtual,
      tipo: "subida",
      motivo: "checagens_aprovadas",
      checagens: {
        dias_saudaveis: diasSaudaveis,
        dias_medidos: diasMedidos,
        dias_no_teto: diasNoTeto,
        idade_dias: idadeDias,
        taxa_resposta_passo_atual: taxaAtual,
        taxa_resposta_passo_anterior: linha.taxa_resposta_passo_anterior,
        backlog,
      },
      hojeSP,
      requestId,
    });
    if (!trocaSubida.aplicada) {
      logger.warn("[escada] subida abortada — passo mudou entre leitura e escrita", {
        organization_id: organizationId,
        tenant_id: fonte.tenantId,
        de_passo: linha.passo,
        para_passo: paraPasso,
      });
      return {
        avaliada: true,
        tenantId: fonte.tenantId,
        passo: linha.passo,
        teto,
        acao: "nenhuma",
        detalhe: { motivo: "passo_mudou_entre_leitura_e_escrita" },
      };
    }
    logger.info("[escada] subida aplicada", {
      organization_id: organizationId,
      tenant_id: fonte.tenantId,
      de_passo: linha.passo,
      para_passo: paraPasso,
      de_teto: teto,
      para_teto: paraTeto,
    });
    return {
      avaliada: true,
      tenantId: fonte.tenantId,
      passo: paraPasso,
      teto: paraTeto,
      acao: "subida",
    };
  } catch (err) {
    logger.warn("[escada] avaliação falhou — a fila segue sem a escada nesta rodada", {
      organization_id: organizationId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { avaliada: false, motivo: "erro_de_leitura" };
  }
}

/**
 * Clamp do teto da campanha (todo tick): se o `daily_limit` está acima do
 * teto do passo, volta ao teto. Não sobe o limite por aqui — só desce.
 */
async function clampTetoDaCampanha(
  pool: pg.Pool,
  organizationId: string,
  campaignId: string,
  linha: LinhaDaEscada,
  teto: number,
  requestId: string,
): Promise<{ aplicado: boolean; anterior: number | null }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const escrito = await escreverTetoNaCampanha(
      client,
      organizationId,
      campaignId,
      teto,
      linha.teto_aplicado,
    );
    // A regra de dono do valor já deixa o valor menor do operador quieto:
    // só há clamp quando o valor estava ACIMA do teto do passo.
    const clampou = escrito.aplicado < (escrito.anterior ?? 10) && escrito.aplicado === teto;
    if (clampou) {
      await registrarEventoDaEscada(
        client,
        organizationId,
        linha.tenant_id,
        "clamp",
        linha.passo,
        linha.passo,
        escrito.anterior,
        teto,
        "daily_limit_acima_do_teto_do_passo",
        { teto_campanha_anterior: escrito.anterior, teto_campanha_aplicado: teto },
        requestId,
      );
    }
    await client.query("COMMIT");
    return { aplicado: clampou, anterior: escrito.anterior };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function persistirContadores(
  pool: pg.Pool,
  organizationId: string,
  tenantId: number,
  contadores: {
    diasSaudaveis: number;
    diasMedidos: number;
    diasNoTeto: number;
    respostasNoPasso: number;
    enviadosNoPasso: number;
    ultimaAvaliacaoEm: string;
  },
): Promise<void> {
  await pool.query(
    `UPDATE public.prospecting_escada
        SET dias_saudaveis = $3, dias_medidos = $4, dias_no_teto = $5,
            respostas_no_passo = $6, enviados_no_passo = $7,
            ultima_avaliacao_em = $8::date, updated_at = now()
      WHERE organization_id = $1 AND tenant_id = $2`,
    [
      organizationId,
      tenantId,
      contadores.diasSaudaveis,
      contadores.diasMedidos,
      contadores.diasNoTeto,
      contadores.respostasNoPasso,
      contadores.enviadosNoPasso,
      contadores.ultimaAvaliacaoEm,
    ],
  );
}

async function marcarAvaliacaoAte(
  pool: pg.Pool,
  organizationId: string,
  tenantId: number,
  ate: string,
): Promise<void> {
  await pool.query(
    `UPDATE public.prospecting_escada
        SET ultima_avaliacao_em = $3::date, updated_at = now()
      WHERE organization_id = $1 AND tenant_id = $2`,
    [organizationId, tenantId, ate],
  );
}

// ---------------------------------------------------------------------------
// Fixação manual do passo (a decisão do dono sobrepõe a escada)
// ---------------------------------------------------------------------------

export interface FixacaoManualDaEscada {
  organizationId: string;
  tenantId: number;
  /** Passo fixado (0–4). */
  passo: PassoDaEscada;
  /** Teto manual (1–50). Acima de 50, o schema da campanha (`LIMITE_DIARIO`, max 50) recusa — é decisão de schema, não desta peça. */
  teto: number;
  motivo: string;
  requestId?: string;
}

/**
 * Fixa o passo de um tenant manualmente: a avaliação passa a pular o tenant
 * (sem subida, descida ou clamp) até a liberação. O `daily_limit` da
 * campanha é escrito com o teto fixado — a fixação é a decisão explícita do
 * dono, não uma sugestão.
 */
export async function fixarPassoDaEscada(
  pool: pg.Pool,
  fixacao: FixacaoManualDaEscada,
): Promise<void> {
  if (fixacao.passo < 0 || fixacao.passo > 4) {
    throw new Error(`passo inválido para fixação: ${fixacao.passo}`);
  }
  if (!Number.isInteger(fixacao.teto) || fixacao.teto < 1 || fixacao.teto > 50) {
    throw new Error(`teto manual fora de 1..50: ${fixacao.teto}`);
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const linha = await client.query<{ passo: number; teto_aplicado: number }>(
      `SELECT passo, teto_aplicado FROM public.prospecting_escada
        WHERE organization_id = $1 AND tenant_id = $2 FOR UPDATE`,
      [fixacao.organizationId, fixacao.tenantId],
    );
    const anterior = linha.rows?.[0];
    if (!anterior) throw new Error(`tenant ${fixacao.tenantId} sem linha na escada`);
    await client.query(
      `UPDATE public.prospecting_escada
          SET passo = $3, teto_aplicado = $4, teto_direito_adquirido = NULL,
              dias_saudaveis = 0, dias_medidos = 0, dias_no_teto = 0,
              respostas_no_passo = 0, enviados_no_passo = 0,
              taxa_resposta_passo_anterior = NULL,
              entrou_no_passo_em = CURRENT_DATE, trava_subida_ate = NULL,
              fixado_manualmente = true, updated_at = now()
        WHERE organization_id = $1 AND tenant_id = $2`,
      [fixacao.organizationId, fixacao.tenantId, fixacao.passo, fixacao.teto],
    );
    await client.query(
      `UPDATE public.prospecting_campaigns
          SET config = coalesce(config, '{}'::jsonb) || jsonb_build_object('daily_limit', $3::int),
              updated_at = now()
        WHERE organization_id = $1
          AND id = (SELECT fila_b2b_campaign_id FROM public.webhook_sources
                     WHERE organization_id = $1 AND fila_b2b_tenant_id = $2
                     ORDER BY created_at ASC LIMIT 1)`,
      [fixacao.organizationId, fixacao.tenantId, fixacao.teto],
    );
    await registrarEventoDaEscada(
      client,
      fixacao.organizationId,
      fixacao.tenantId,
      "fixacao_manual",
      anterior.passo,
      fixacao.passo,
      anterior.teto_aplicado,
      fixacao.teto,
      fixacao.motivo,
      {},
      fixacao.requestId ?? randomUUID(),
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Libera o passo fixado: a escada volta a avaliar o tenant (no passo atual, contadores zerados). */
export async function liberarPassoDaEscada(
  pool: pg.Pool,
  organizationId: string,
  tenantId: number,
  motivo: string,
  requestId: string = randomUUID(),
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const linha = await client.query<{ passo: number; teto_aplicado: number }>(
      `SELECT passo, teto_aplicado FROM public.prospecting_escada
        WHERE organization_id = $1 AND tenant_id = $2 FOR UPDATE`,
      [organizationId, tenantId],
    );
    const anterior = linha.rows?.[0];
    if (!anterior) throw new Error(`tenant ${tenantId} sem linha na escada`);
    await client.query(
      `UPDATE public.prospecting_escada
          SET fixado_manualmente = false,
              dias_saudaveis = 0, dias_medidos = 0, dias_no_teto = 0,
              respostas_no_passo = 0, enviados_no_passo = 0,
              taxa_resposta_passo_anterior = NULL,
              entrou_no_passo_em = CURRENT_DATE, trava_subida_ate = NULL,
              updated_at = now()
        WHERE organization_id = $1 AND tenant_id = $2`,
      [organizationId, tenantId],
    );
    await registrarEventoDaEscada(
      client,
      organizationId,
      tenantId,
      "fixacao_manual",
      anterior.passo,
      anterior.passo,
      anterior.teto_aplicado,
      anterior.teto_aplicado,
      motivo,
      { acao: "liberar" },
      requestId,
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
