/**
 * Modo `lead_site`: a IA só responde quem está na lista de prospecção com
 * site gerado.
 *
 * A prova é identidade exata na MESMA organização e no MESMO contato:
 * - item da fila de prospecção ainda pendente ou já enviado, com `lead_id`
 *   e `site_url`; ou
 * - card do CRM com identidade externa do lead e URL do site gerado.
 *
 * Histórico, conversa aberta, carimbo de campanha/automação e mensagem nova
 * NÃO provam pertencimento. É a trava para número pessoal/compartilhado do
 * tenant: conversa pessoal fora da lista recebe zero resposta da IA.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type pg from "pg";

export const AI_GATE_LEAD_SITE = "lead_site" as const;

export function canalLeadSite(metadata: unknown): boolean {
  return (
    metadata !== null &&
    typeof metadata === "object" &&
    !Array.isArray(metadata) &&
    (metadata as Record<string, unknown>).ai_gate_mode === AI_GATE_LEAD_SITE
  );
}

/** Organização SDR de tenant da FraLib; a central de cadastro é outra slug. */
export function organizacaoTenantSdr(slug: string | null | undefined): boolean {
  return typeof slug === "string" && /^fralib-tenant-\d+$/.test(slug);
}

/**
 * Tenant SDR exige lead/site mesmo se a metadata regredir para gate aberto.
 * Outras organizações só exigem quando o canal foi posto neste modo.
 */
export function exigeLeadSite(slug: string | null | undefined, metadata: unknown): boolean {
  return organizacaoTenantSdr(slug) || canalLeadSite(metadata);
}

/** Leitura mínima para falhar fechado quando a consulta completa quebra. */
export async function conversaExigeLeadSitePg(
  pool: pg.Pool,
  input: { organizationId: string; conversationId: string },
): Promise<boolean> {
  const { rows } = await pool.query<{
    slug: string | null;
    channel_metadata: unknown;
  }>(
    `select o.slug, cs.metadata as channel_metadata
       from conversations cv
       join organizations o on o.id = cv.organization_id
       left join channel_sessions cs
         on cs.id = cv.channel_session_id and cs.organization_id = cv.organization_id
      where cv.organization_id = $1 and cv.id = $2`,
    [input.organizationId, input.conversationId],
  );
  const row = rows[0];
  return row ? exigeLeadSite(row.slug, row.channel_metadata) : false;
}

function textoNaoVazio(valor: unknown): valor is string {
  return typeof valor === "string" && valor.trim() !== "";
}

function tenantConfere(slug: string | null | undefined, tenantId: unknown): boolean {
  if (tenantId === null || tenantId === undefined || tenantId === "") return true;
  const tenant = String(tenantId).trim();
  if (!/^\d+$/.test(tenant)) return false;
  return slug === `fralib-tenant-${tenant}` || (tenant === "2" && slug === "fralib-sdr");
}

export interface ItemFilaLeadSite {
  tenant_id?: unknown;
  lead_id?: unknown;
  site_url?: unknown;
  status?: unknown;
}

export interface CardLeadSite {
  external_id?: unknown;
  custom_fields?: unknown;
}

export function itemDaFilaProvaLeadSite(
  item: ItemFilaLeadSite | null | undefined,
  slugOrganizacao?: string | null,
): boolean {
  return (
    item != null &&
    (item.status === "pending" || item.status === "sent") &&
    textoNaoVazio(item.lead_id) &&
    textoNaoVazio(item.site_url) &&
    tenantConfere(slugOrganizacao, item.tenant_id)
  );
}

export function cardProvaLeadSite(
  card: CardLeadSite | null | undefined,
  slugOrganizacao?: string | null,
): boolean {
  if (card == null) return false;
  const custom =
    card.custom_fields !== null &&
    typeof card.custom_fields === "object" &&
    !Array.isArray(card.custom_fields)
      ? (card.custom_fields as Record<string, unknown>)
      : {};
  const identidade =
    (textoNaoVazio(card.external_id) && card.external_id.startsWith("fralib_lead_")) ||
    textoNaoVazio(custom.fralib_lead_id);
  const site = textoNaoVazio(custom.site_novo_url) ? custom.site_novo_url : custom.site_url;
  return identidade && textoNaoVazio(site) && tenantConfere(slugOrganizacao, custom.tenant_id);
}

/**
 * Predicado SQL da mesma prova, para os caminhos `pg`.
 *
 * `organizationExpr` e `contactExpr` são expressões internas fixas dos
 * chamadores (colunas/parâmetros), nunca texto vindo de fora.
 */
export function sqlLeadSiteElegivel(organizationExpr: string, contactExpr: string): string {
  return `(
    exists (
      select 1
        from prospecting_queue_items q
        join organizations oq on oq.id = q.organization_id
       where q.organization_id = ${organizationExpr}
         and q.contact_id = ${contactExpr}
         and q.status in ('pending', 'sent')
         and nullif(btrim(q.lead_id), '') is not null
         and nullif(btrim(q.site_url), '') is not null
         and (
           q.tenant_id is null
           or oq.slug = 'fralib-tenant-' || q.tenant_id::text
           or (q.tenant_id = 2 and oq.slug = 'fralib-sdr')
         )
    )
    or exists (
      select 1
        from crm_leads l
        join organizations ol on ol.id = l.organization_id
       where l.organization_id = ${organizationExpr}
         and l.contact_id = ${contactExpr}
         and (
           l.external_id like 'fralib_lead_%'
           or nullif(btrim(l.custom_fields->>'fralib_lead_id'), '') is not null
         )
         and nullif(
               btrim(coalesce(l.custom_fields->>'site_novo_url', l.custom_fields->>'site_url')),
               ''
             ) is not null
         and (
           nullif(btrim(l.custom_fields->>'tenant_id'), '') is null
           or ol.slug = 'fralib-tenant-' || btrim(l.custom_fields->>'tenant_id')
           or (btrim(l.custom_fields->>'tenant_id') = '2' and ol.slug = 'fralib-sdr')
         )
    )
  )`;
}

/** Prova via supabase-js para os caminhos sem pool `pg`. Erro lança: falha fechada. */
export async function contatoEhLeadSiteSupabase(
  admin: Pick<SupabaseClient, "from">,
  input: { organizationId: string; contactId: string; slug?: string | null },
): Promise<boolean> {
  const [org, fila, cards] = await Promise.all([
    input.slug !== undefined
      ? Promise.resolve({ data: { slug: input.slug }, error: null })
      : admin.from("organizations").select("slug").eq("id", input.organizationId).maybeSingle(),
    admin
      .from("prospecting_queue_items")
      .select("tenant_id, lead_id, site_url, status")
      .eq("organization_id", input.organizationId)
      .eq("contact_id", input.contactId)
      .in("status", ["pending", "sent"])
      .not("site_url", "is", null)
      .limit(20),
    admin
      .from("crm_leads")
      .select("external_id, custom_fields")
      .eq("organization_id", input.organizationId)
      .eq("contact_id", input.contactId)
      .limit(20),
  ]);
  if (org.error) throw new Error(`lead_site: organização — ${org.error.message}`);
  if (fila.error) throw new Error(`lead_site: fila — ${fila.error.message}`);
  if (cards.error) throw new Error(`lead_site: card — ${cards.error.message}`);
  const slug = (org.data as { slug?: string | null } | null)?.slug ?? null;
  return (
    ((fila.data ?? []) as ItemFilaLeadSite[]).some((item) => itemDaFilaProvaLeadSite(item, slug)) ||
    ((cards.data ?? []) as CardLeadSite[]).some((card) => cardProvaLeadSite(card, slug))
  );
}
