import { randomUUID } from "node:crypto";
import { type NextRequest } from "next/server";
import { z } from "zod";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { leadDaOrg } from "@/lib/solar/servidor";
import { STATUS_DA_DECISAO, TIPOS_DE_DECISAO } from "@/lib/solar/vocabulario";
import { createAdminClient } from "@/lib/supabase/admin";

const COLUNAS =
  "id, tipo, titulo, descricao, lead_id, conversation_id, valor_cents, prazo, status, criado_por_kind, decidido_por_user_id, decidido_em, motivo_decisao, created_at, updated_at";

const querySchema = z.object({
  status: z.enum([...STATUS_DA_DECISAO, "todas"]).default("pendente"),
});

const criarSchema = z
  .object({
    tipo: z.enum(TIPOS_DE_DECISAO),
    titulo: z.string().trim().min(1).max(200),
    descricao: z.string().trim().max(2000).nullable().optional(),
    lead_id: z.string().uuid().nullable().optional(),
    conversation_id: z.string().uuid().nullable().optional(),
    valor_cents: z.number().int().min(0).nullable().optional(),
    prazo: z.string().datetime({ offset: true }).nullable().optional(),
  })
  .strict();

/** GET /api/v1/solar/decisoes?status=pendente — a fila de decisões por botão. */
export async function GET(req: NextRequest) {
  const requestId = randomUUID();
  const auth = await requireRole("viewer", { requestId, resource: "solar_decisoes" });
  if (!auth.ok) return auth.response;

  const query = querySchema.safeParse(Object.fromEntries(req.nextUrl.searchParams));
  if (!query.success) {
    return fail("validation_error", "Filtro inválido.", 400, { requestId });
  }

  const db = createAdminClient();
  let q = db
    .from("solar_decisoes")
    .select(COLUNAS)
    .eq("organization_id", auth.org.orgId)
    .order("prazo", { ascending: true, nullsFirst: false })
    .order("created_at", { ascending: true })
    .limit(200);
  if (query.data.status !== "todas") q = q.eq("status", query.data.status);
  const { data, error } = await q;
  if (error) {
    return fail("internal_error", "Não foi possível listar as decisões.", 500, { requestId });
  }

  // Nome do lead para a tela não mostrar UUID.
  const leadIds = [...new Set((data ?? []).map((d) => d.lead_id).filter(Boolean))] as string[];
  const titulos = new Map<string, string>();
  if (leadIds.length > 0) {
    const { data: leads } = await db
      .from("crm_leads")
      .select("id, title")
      .eq("organization_id", auth.org.orgId)
      .in("id", leadIds);
    for (const lead of leads ?? []) titulos.set(lead.id, lead.title);
  }

  return ok(
    (data ?? []).map((d) => ({
      ...d,
      lead_titulo: d.lead_id ? (titulos.get(d.lead_id) ?? null) : null,
    })),
    { requestId },
  );
}

/**
 * POST /api/v1/solar/decisoes — quem pede a decisão (o agente, quando a
 * permissão dele é "pergunta antes", ou a operação) cria o pedido. A
 * empresa responde em PATCH /api/v1/solar/decisoes/[id].
 */
export async function POST(req: NextRequest) {
  const requestId = randomUUID();
  const suporteNegado = await requireSupportWrite();
  if (suporteNegado) return suporteNegado;
  const auth = await requireRole("agent", { requestId, resource: "solar_decisoes" });
  if (!auth.ok) return auth.response;

  const corpo = criarSchema.safeParse(await req.json().catch(() => null));
  if (!corpo.success) {
    return fail("validation_error", "Decisão inválida.", 400, {
      requestId,
      details: corpo.error.flatten(),
    });
  }

  const db = createAdminClient();
  if (corpo.data.lead_id && !(await leadDaOrg(db, auth.org.orgId, corpo.data.lead_id))) {
    return fail("not_found", "Lead não encontrado nesta empresa.", 404, { requestId });
  }

  const { data, error } = await db
    .from("solar_decisoes")
    .insert({
      organization_id: auth.org.orgId,
      tipo: corpo.data.tipo,
      titulo: corpo.data.titulo,
      descricao: corpo.data.descricao ?? null,
      lead_id: corpo.data.lead_id ?? null,
      conversation_id: corpo.data.conversation_id ?? null,
      valor_cents: corpo.data.valor_cents ?? null,
      prazo: corpo.data.prazo ?? null,
      criado_por_kind: "humano",
    })
    .select(COLUNAS)
    .single();
  if (error || !data) {
    return fail("internal_error", "Não foi possível criar a decisão.", 500, { requestId });
  }

  void audit({
    action: "solar.decisao_criada",
    actorUserId: auth.user.id,
    organizationId: auth.org.orgId,
    resourceType: "solar_decisoes",
    resourceId: data.id,
    requestId,
    metadata: { tipo: data.tipo, lead_id: data.lead_id },
  });
  return ok(data, { status: 201, requestId });
}
