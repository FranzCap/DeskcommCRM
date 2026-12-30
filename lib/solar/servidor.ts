/**
 * Lado servidor do painel solar: leitura/escrita de `settings.solar` e a
 * nota na timeline do lead.
 *
 * As rotas `/api/v1/solar/*` usam o client admin (service role, bypassa
 * RLS) — por isso TODA consulta filtra `organization_id` resolvido da
 * sessão, nunca do corpo. A RLS das tabelas `solar_*` é a segunda cerca,
 * para quem falar direto com o PostgREST.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";
import type { createAdminClient } from "@/lib/supabase/admin";

function objeto(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v)
    ? { ...(v as Record<string, unknown>) }
    : {};
}

export async function lerSettingsDaOrg(
  db: SupabaseClient,
  organizationId: string,
): Promise<Record<string, unknown> | null> {
  const { data, error } = await db
    .from("organizations")
    .select("settings, timezone")
    .eq("id", organizationId)
    .maybeSingle();
  if (error || !data) return null;
  return data as Record<string, unknown>;
}

/**
 * Grava uma chave dentro de `settings.solar` sem apagar o resto do
 * `settings` (marca, propostas, segurança…). Lê, mescla no nível superior
 * e grava — `jsonb_set` não cria chave intermediária ausente, então a
 * mescla é feita aqui, inteira.
 */
export async function gravarChaveSolar(
  admin: ReturnType<typeof createAdminClient>,
  organizationId: string,
  chave: string,
  valor: unknown,
): Promise<boolean> {
  const linha = await lerSettingsDaOrg(admin, organizationId);
  if (!linha) return false;
  const settings = objeto(linha.settings);
  const solar = objeto(settings.solar);
  solar[chave] = valor;
  settings.solar = solar;
  const { error } = await admin.from("organizations").update({ settings }).eq("id", organizationId);
  if (error) {
    logger.warn("solar: não foi possível gravar settings.solar", {
      organization_id: organizationId,
      chave,
      detalhe: error.message,
    });
    return false;
  }
  return true;
}

/**
 * Nota na timeline do lead (`crm_lead_activities`). É o "efeito registrado"
 * da decisão e da mudança de financiamento: quem abrir o lead no kanban vê
 * o que foi decidido, por quem e quando. Falha aqui não desfaz a decisão —
 * ela já está gravada na tabela própria e na auditoria — mas é logada.
 */
export async function registrarNotaNoLead(
  db: SupabaseClient,
  args: {
    organizationId: string;
    leadId: string;
    tipo: string;
    texto: string;
    atorUserId: string | null;
    payload?: Record<string, unknown>;
  },
): Promise<void> {
  const { error } = await db.from("crm_lead_activities").insert({
    organization_id: args.organizationId,
    lead_id: args.leadId,
    type: args.tipo,
    source_module: "solar",
    actor_kind: args.atorUserId ? "user" : "system",
    performed_by_user_id: args.atorUserId,
    payload: { texto: args.texto, ...(args.payload ?? {}) },
    metadata: {},
  });
  if (error) {
    logger.warn("solar: nota na timeline do lead não gravou", {
      organization_id: args.organizationId,
      lead_id: args.leadId,
      tipo: args.tipo,
      detalhe: error.message,
    });
  }
}

/** O lead existe NESTA organização? (FK sozinha não garante o tenant.) */
export async function leadDaOrg(
  db: SupabaseClient,
  organizationId: string,
  leadId: string,
): Promise<{ id: string; title: string; contact_id: string | null } | null> {
  const { data } = await db
    .from("crm_leads")
    .select("id, title, contact_id")
    .eq("organization_id", organizationId)
    .eq("id", leadId)
    .maybeSingle();
  return (data as { id: string; title: string; contact_id: string | null } | null) ?? null;
}
