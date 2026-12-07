/**
 * LEITURA da Fila B2B (`prospecting_queue_items`) para a tela da fila
 * (`/app/prospecting/fila`).
 *
 * Até aqui a fila só existia para quem a opera por dentro: o tick a drena, o
 * worker a escreve, e ninguém via o que está esperando, o que travou e o que
 * foi enviado. Esta é a leitura que a tela usa — e só ela: nada aqui escreve,
 * cancela ou reenfileira.
 *
 * ─── Isolamento ─────────────────────────────────────────────────────────────
 *
 * Toda query filtra `organization_id` da autorização, nunca do pedido — o pool
 * é service role e bypassa o RLS, então o filtro manual é a fronteira (a
 * policy da tabela existe e é provada por
 * `tests/invariants/rls-isolation.test.ts`, mas a rota não passa por ela).
 *
 * ─── O lead ─────────────────────────────────────────────────────────────────
 *
 * `lead_id` é TEXTO livre, não FK: o `site_ready` grava o id do card do CRM
 * (UUID em texto) e a ingestão aceita o que o chamador mandar. O join com o
 * card é por `crm_leads.id::text = q.lead_id` — o cast é no lado do UUID, e
 * não no do texto, porque nem todo `lead_id` é UUID válido (o seed do
 * invariante usa `lead-rls-inv-…`) e o cast inverso quebraria a lista inteira
 * numa linha só. Sem card, a linha continua aparecendo, com o `lead_id` cru.
 *
 * ─── "Travado" ──────────────────────────────────────────────────────────────
 *
 * Item `reserved`/`sending` sem mexer há mais de 10 minutos: a MESMA régua
 * da recuperação automática (`recuperarItensPresosEmReserved`, em
 * `fila-b2b-store.ts`, timeout padrão 10 min). A tela só MOSTRA o travado —
 * quem recupera é o tick, não a leitura.
 */
import type pg from "pg";
import { z } from "zod";

/** Estados do CHECK de `prospecting_queue_items.status` (migration 9514). */
export const STATUS_DA_FILA_B2B = [
  "pending",
  "reserved",
  "sending",
  "sent",
  "failed",
  "replied",
  "optout",
  "cancelled",
  "blocked_lgpd",
] as const;
export type StatusDaFilaB2B = (typeof STATUS_DA_FILA_B2B)[number];

/** Origens do CHECK de `prospecting_queue_items.origin` (migration 9514). */
export const ORIGENS_DA_FILA_B2B = ["site_gerado", "hunter_b2b", "superadmin_pendente"] as const;
export type OrigemDaFilaB2B = (typeof ORIGENS_DA_FILA_B2B)[number];

/** Finalidades (`finalidade`, migration 9518): primeira abordagem ou follow-up. */
export const FINALIDADES_DA_FILA_B2B = ["abordagem_inicial", "followup"] as const;
export type FinalidadeDaFilaB2B = (typeof FINALIDADES_DA_FILA_B2B)[number];

/**
 * Minutos sem mexer para um item `reserved`/`sending` contar como preso —
 * o mesmo timeout da recuperação automática.
 */
export const MINUTOS_PARA_ITEM_PRESO_NA_FILA = 10;

/** Rótulos da tela, na ordem em que os filtros aparecem. */
export const ROTULOS_DOS_STATUS_DA_FILA: Record<StatusDaFilaB2B, string> = {
  pending: "Na fila",
  reserved: "Reservado",
  sending: "Enviando",
  sent: "Enviado",
  failed: "Falhou",
  replied: "Respondeu",
  optout: "Pediu para parar",
  cancelled: "Cancelado",
  blocked_lgpd: "Bloqueado (LGPD)",
};

/** Filtros da lista, validados na borda da rota (tudo vem da query string). */
export const filtrosDaFilaB2BSchema = z.object({
  status: z.enum(STATUS_DA_FILA_B2B).optional(),
  origin: z.enum(ORIGENS_DA_FILA_B2B).optional(),
  finalidade: z.enum(FINALIDADES_DA_FILA_B2B).optional(),
  tenant_id: z.coerce.number().int().positive().optional(),
  campaign_id: z.string().uuid().optional(),
  /** Busca por título do card, nome do contato ou id do lead. */
  busca: z.string().trim().min(1).max(120).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
export type FiltrosDaFilaB2B = z.infer<typeof filtrosDaFilaB2BSchema>;

/** Uma linha da lista: o item da fila com o que a tela precisa para mostrá-lo. */
export interface ItemDaFilaB2B {
  id: string;
  organization_id: string;
  tenant_id: number;
  lead_id: string;
  origin: OrigemDaFilaB2B;
  finalidade: FinalidadeDaFilaB2B;
  priority: number;
  status: StatusDaFilaB2B;
  campaign_id: string | null;
  campaign_name: string | null;
  channel_session_id: string | null;
  channel_name: string | null;
  agent_id: string | null;
  contact_id: string | null;
  contact_name: string | null;
  contact_phone: string | null;
  conversation_id: string | null;
  site_url: string | null;
  external_id: string | null;
  attempts: number;
  last_error: string | null;
  reserved_at: string | null;
  sent_at: string | null;
  next_send_at: string | null;
  created_at: string;
  updated_at: string;
  /** Título do card do CRM, quando o `lead_id` casa com um card da org. */
  lead_title: string | null;
  /** `reserved`/`sending` sem mexer há mais que o timeout da recuperação. */
  travado: boolean;
}

/** Um evento da trilha de auditoria do item (`prospecting_queue_events`). */
export interface EventoDoItemDaFila {
  event_type: string;
  request_id: string | null;
  payload: unknown;
  created_at: string;
}

/** O detalhe: o item, com a trilha de eventos dele. */
export interface DetalheDoItemDaFilaB2B {
  item: ItemDaFilaB2B;
  eventos: EventoDoItemDaFila[];
}

/** Contagem por estado, com o total da lista filtrada. */
export interface ContagensDaFilaB2B {
  por_status: Record<StatusDaFilaB2B, number>;
  total: number;
}

const COLUNAS_DA_LISTA = `
  q.id, q.organization_id, q.tenant_id, q.lead_id, q.origin, q.finalidade,
  q.priority, q.status, q.campaign_id, q.channel_session_id, q.agent_id,
  q.contact_id, q.conversation_id, q.site_url, q.external_id, q.attempts,
  q.last_error, q.reserved_at, q.sent_at, q.next_send_at, q.created_at,
  q.updated_at,
  l.title AS lead_title,
  ct.display_name AS contact_name,
  ct.phone_number AS contact_phone,
  c.name AS campaign_name,
  cs.display_name AS channel_name,
  (q.status IN ('reserved', 'sending')
   AND q.updated_at < now() - ($1 || ' minutes')::interval) AS travado
`;

const JOINS_DA_LISTA = `
  FROM public.prospecting_queue_items q
  LEFT JOIN public.crm_leads l
    ON l.organization_id = q.organization_id AND l.id::text = q.lead_id
  LEFT JOIN public.contacts ct
    ON ct.organization_id = q.organization_id AND ct.id = q.contact_id
  LEFT JOIN public.prospecting_campaigns c
    ON c.organization_id = q.organization_id AND c.id = q.campaign_id
  LEFT JOIN public.channel_sessions cs
    ON cs.organization_id = q.organization_id AND cs.id = q.channel_session_id
`;

/**
 * O `WHERE` dos filtros que valem para a lista E para as contagens — sem o
 * `status` e sem a org, que cada query põe com o número dela. `inicio` é o
 * número do primeiro `$` dos filtros (a lista tem o timeout em `$1` e a org
 * em `$2`, então os filtros começam em `$3`; as contagens têm só a org em
 * `$1`, então começam em `$2`).
 *
 * As contagens usam os mesmos filtros MENOS o estado — senão cada contador
 * só contaria ele mesmo e o filtro por estado esvaziaria os outros.
 */
function whereDosFiltros(
  filtros: FiltrosDaFilaB2B,
  inicio: number,
): { sql: string; params: unknown[]; proximo: number } {
  const partes: string[] = [];
  const params: unknown[] = [];
  let n = inicio;
  if (filtros.origin !== undefined) {
    params.push(filtros.origin);
    partes.push(`q.origin = $${n}`);
    n += 1;
  }
  if (filtros.finalidade !== undefined) {
    params.push(filtros.finalidade);
    partes.push(`q.finalidade = $${n}`);
    n += 1;
  }
  if (filtros.tenant_id !== undefined) {
    params.push(filtros.tenant_id);
    partes.push(`q.tenant_id = $${n}`);
    n += 1;
  }
  if (filtros.campaign_id !== undefined) {
    params.push(filtros.campaign_id);
    partes.push(`q.campaign_id = $${n}`);
    n += 1;
  }
  if (filtros.busca !== undefined) {
    params.push(`%${filtros.busca}%`);
    partes.push(
      `(l.title ILIKE $${n} OR ct.display_name ILIKE $${n} OR q.lead_id ILIKE $${n})`,
    );
    n += 1;
  }
  return { sql: partes.length > 0 ? ` AND ${partes.join(" AND ")}` : "", params, proximo: n };
}

/**
 * Lista os itens da fila da organização, mais recentes primeiro, com as
 * contagens por estado (sob os mesmos filtros, menos o estado) e o total.
 */
export async function listarItensDaFilaB2B(
  pool: pg.Pool,
  organizationId: string,
  filtros: FiltrosDaFilaB2B,
): Promise<{
  items: ItemDaFilaB2B[];
  contagens: ContagensDaFilaB2B;
  limit: number;
  offset: number;
  /** Tenants com item na fila — as opções do filtro por tenant. */
  tenants: number[];
  /** Campanhas com item na fila — as opções do filtro por campanha. */
  campanhas: { id: string; name: string }[];
}> {
  // Lista: $1 timeout do "travado", $2 org, filtros a partir de $3.
  const filtrosDaLista = whereDosFiltros(filtros, 3);
  const paramsDaLista: unknown[] = [
    String(MINUTOS_PARA_ITEM_PRESO_NA_FILA),
    organizationId,
    ...filtrosDaLista.params,
  ];
  let sqlDaLista = `SELECT ${COLUNAS_DA_LISTA} ${JOINS_DA_LISTA}
    WHERE q.organization_id = $2${filtrosDaLista.sql}`;
  if (filtros.status !== undefined) {
    paramsDaLista.push(filtros.status);
    sqlDaLista += ` AND q.status = $${filtrosDaLista.proximo}`;
  }
  paramsDaLista.push(filtros.limit, filtros.offset);
  const numeroDoLimit = filtrosDaLista.proximo + (filtros.status !== undefined ? 1 : 0);
  sqlDaLista += ` ORDER BY q.created_at DESC LIMIT $${numeroDoLimit} OFFSET $${numeroDoLimit + 1}`;

  // Contagens: $1 org, filtros a partir de $2, sem o estado.
  const filtrosDasContagens = whereDosFiltros(filtros, 2);
  const sqlDasContagens = `SELECT q.status, count(*)::text AS total
     FROM public.prospecting_queue_items q
     LEFT JOIN public.crm_leads l
       ON l.organization_id = q.organization_id AND l.id::text = q.lead_id
     LEFT JOIN public.contacts ct
       ON ct.organization_id = q.organization_id AND ct.id = q.contact_id
    WHERE q.organization_id = $1${filtrosDasContagens.sql}
    GROUP BY q.status`;

  const [lista, contagens, tenants, campanhas] = await Promise.all([
    pool.query<ItemDaFilaB2B>(sqlDaLista, paramsDaLista),
    pool.query<{ status: StatusDaFilaB2B; total: string }>(sqlDasContagens, [
      organizationId,
      ...filtrosDasContagens.params,
    ]),
    pool.query<{ tenant_id: number }>(
      `SELECT DISTINCT q.tenant_id
         FROM public.prospecting_queue_items q
        WHERE q.organization_id = $1
        ORDER BY q.tenant_id`,
      [organizationId],
    ),
    pool.query<{ id: string; name: string }>(
      `SELECT DISTINCT c.id, c.name
         FROM public.prospecting_queue_items q
         JOIN public.prospecting_campaigns c
           ON c.organization_id = q.organization_id AND c.id = q.campaign_id
        WHERE q.organization_id = $1
        ORDER BY c.name`,
      [organizationId],
    ),
  ]);
  const porStatus = Object.fromEntries(
    STATUS_DA_FILA_B2B.map((s) => [s, 0]),
  ) as Record<StatusDaFilaB2B, number>;
  let total = 0;
  for (const linha of contagens.rows) {
    porStatus[linha.status] = Number(linha.total);
    total += Number(linha.total);
  }
  return {
    items: lista.rows,
    contagens: { por_status: porStatus, total },
    limit: filtros.limit,
    offset: filtros.offset,
    tenants: tenants.rows.map((t) => t.tenant_id),
    campanhas: campanhas.rows,
  };
}

/** O item com a trilha de eventos dele, ou `null` quando não é desta org. */
export async function lerItemDaFilaB2B(
  pool: pg.Pool,
  organizationId: string,
  itemId: string,
): Promise<DetalheDoItemDaFilaB2B | null> {
  const { rows } = await pool.query<ItemDaFilaB2B>(
    `SELECT ${COLUNAS_DA_LISTA} ${JOINS_DA_LISTA}
      WHERE q.organization_id = $2 AND q.id = $3`,
    [String(MINUTOS_PARA_ITEM_PRESO_NA_FILA), organizationId, itemId],
  );
  const item = rows[0];
  if (!item) return null;
  const eventos = await pool.query<EventoDoItemDaFila>(
    `SELECT event_type, request_id, payload, created_at
       FROM public.prospecting_queue_events
      WHERE organization_id = $1 AND queue_item_id = $2
      ORDER BY created_at DESC
      LIMIT 50`,
    [organizationId, itemId],
  );
  return { item, eventos: eventos.rows };
}
