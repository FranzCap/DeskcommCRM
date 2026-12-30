import { randomUUID } from "node:crypto";
import { type NextRequest } from "next/server";
import { z } from "zod";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { leadDaOrg, registrarNotaNoLead } from "@/lib/solar/servidor";
import {
  ATIVIDADE_FINANCIAMENTO_SOLAR,
  ROTULO_DO_STATUS_DO_FINANCIAMENTO,
  STATUS_DO_FINANCIAMENTO,
} from "@/lib/solar/vocabulario";
import { createAdminClient } from "@/lib/supabase/admin";

const COLUNAS =
  "id, lead_id, contact_id, portal, status, protocolo, valor_cents, parcela_cents, parcelas, motivo_negativa, enviado_em, decidido_em, criado_por_user_id, created_at, updated_at";

const criarSchema = z
  .object({
    lead_id: z.string().uuid(),
    portal: z.string().trim().min(1).max(80),
    status: z.enum(STATUS_DO_FINANCIAMENTO).default("a_subir"),
    protocolo: z.string().trim().max(120).nullable().optional(),
    valor_cents: z.number().int().min(0).nullable().optional(),
    parcela_cents: z.number().int().min(0).nullable().optional(),
    parcelas: z.number().int().min(1).max(360).nullable().optional(),
  })
  .strict();

/** GET /api/v1/solar/financiamentos — registro por lead, com o nome do lead. */
export async function GET() {
  const requestId = randomUUID();
  const auth = await requireRole("viewer", { requestId, resource: "solar_financiamentos" });
  if (!auth.ok) return auth.response;
  const db = createAdminClient();
  const { data, error } = await db
    .from("solar_financiamentos")
    .select(COLUNAS)
    .eq("organization_id", auth.org.orgId)
    .order("updated_at", { ascending: false })
    .limit(200);
  if (error) {
    return fail("internal_error", "Não foi possível listar os financiamentos.", 500, { requestId });
  }
  const leadIds = [...new Set((data ?? []).map((f) => f.lead_id).filter(Boolean))] as string[];
  const titulos = new Map<string, string>();
  if (leadIds.length > 0) {
    const { data: leads } = await db
      .from("crm_leads")
      .select("id, title")
      .eq("organization_id", auth.org.orgId)
      .in("id", leadIds);
    for (const lead of leads ?? []) titulos.set(lead.id, lead.title);
  }
  // Leads abertos para o cadastro novo escolher sem digitar UUID.
  const { data: abertos } = await db
    .from("crm_leads")
    .select("id, title")
    .eq("organization_id", auth.org.orgId)
    .eq("status", "open")
    .order("updated_at", { ascending: false })
    .limit(100);
  return ok(
    {
      financiamentos: (data ?? []).map((f) => ({
        ...f,
        lead_titulo: f.lead_id ? (titulos.get(f.lead_id) ?? null) : null,
      })),
      leads_abertos: abertos ?? [],
    },
    { requestId },
  );
}

export async function POST(req: NextRequest) {
  const requestId = randomUUID();
  const suporteNegado = await requireSupportWrite();
  if (suporteNegado) return suporteNegado;
  const auth = await requireRole("agent", { requestId, resource: "solar_financiamentos" });
  if (!auth.ok) return auth.response;

  const corpo = criarSchema.safeParse(await req.json().catch(() => null));
  if (!corpo.success) {
    return fail("validation_error", "Financiamento inválido.", 400, {
      requestId,
      details: corpo.error.flatten(),
    });
  }

  const db = createAdminClient();
  const lead = await leadDaOrg(db, auth.org.orgId, corpo.data.lead_id);
  if (!lead) return fail("not_found", "Lead não encontrado nesta empresa.", 404, { requestId });

  const agora = new Date().toISOString();
  const { data, error } = await db
    .from("solar_financiamentos")
    .insert({
      organization_id: auth.org.orgId,
      lead_id: lead.id,
      contact_id: lead.contact_id,
      portal: corpo.data.portal,
      status: corpo.data.status,
      protocolo: corpo.data.protocolo ?? null,
      valor_cents: corpo.data.valor_cents ?? null,
      parcela_cents: corpo.data.parcela_cents ?? null,
      parcelas: corpo.data.parcelas ?? null,
      enviado_em: corpo.data.status === "a_subir" ? null : agora,
      criado_por_user_id: auth.user.id,
    })
    .select(COLUNAS)
    .single();
  if (error || !data) {
    return fail("internal_error", "Não foi possível registrar o financiamento.", 500, {
      requestId,
    });
  }

  await db.from("solar_financiamentos_eventos").insert({
    organization_id: auth.org.orgId,
    financiamento_id: data.id,
    status_anterior: null,
    status_novo: data.status,
    ator_user_id: auth.user.id,
  });
  await registrarNotaNoLead(db, {
    organizationId: auth.org.orgId,
    leadId: lead.id,
    tipo: ATIVIDADE_FINANCIAMENTO_SOLAR,
    texto: `Financiamento ${ROTULO_DO_STATUS_DO_FINANCIAMENTO[data.status as keyof typeof ROTULO_DO_STATUS_DO_FINANCIAMENTO].toLowerCase()} no portal ${data.portal}${data.protocolo ? ` (protocolo ${data.protocolo})` : ""}.`,
    atorUserId: auth.user.id,
    payload: { financiamento_id: data.id, status: data.status, portal: data.portal },
  });

  void audit({
    action: "solar.financiamento_criado",
    actorUserId: auth.user.id,
    organizationId: auth.org.orgId,
    resourceType: "solar_financiamentos",
    resourceId: data.id,
    requestId,
    metadata: { lead_id: lead.id, portal: data.portal, status: data.status },
  });
  return ok(data, { status: 201, requestId });
}
