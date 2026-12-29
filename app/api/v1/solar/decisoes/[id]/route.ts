import { randomUUID } from "node:crypto";
import { type NextRequest } from "next/server";
import { z } from "zod";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { registrarNotaNoLead } from "@/lib/solar/servidor";
import { ATIVIDADE_DECISAO_SOLAR, ROTULO_DO_TIPO_DE_DECISAO } from "@/lib/solar/vocabulario";
import { createAdminClient } from "@/lib/supabase/admin";

const decidirSchema = z
  .object({
    decisao: z.enum(["aprovada", "recusada"]),
    motivo: z.string().trim().max(1000).nullable().optional(),
  })
  .strict();

/**
 * PATCH /api/v1/solar/decisoes/[id] — o botão aprovar/recusar. Só decide
 * quem está pendente (o update condicionado ao status é a trava contra
 * clique duplo e contra duas pessoas decidindo ao mesmo tempo). O efeito
 * fica registrado na timeline do lead e na auditoria, com quem decidiu.
 */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const requestId = randomUUID();
  const suporteNegado = await requireSupportWrite();
  if (suporteNegado) return suporteNegado;
  const auth = await requireRole("manager", { requestId, resource: "solar_decisoes" });
  if (!auth.ok) return auth.response;

  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) {
    return fail("not_found", "Decisão não encontrada.", 404, { requestId });
  }
  const corpo = decidirSchema.safeParse(await req.json().catch(() => null));
  if (!corpo.success) {
    return fail("validation_error", "Decisão inválida.", 400, { requestId });
  }

  const db = createAdminClient();
  const agora = new Date().toISOString();
  const { data, error } = await db
    .from("solar_decisoes")
    .update({
      status: corpo.data.decisao,
      decidido_por_user_id: auth.user.id,
      decidido_em: agora,
      motivo_decisao: corpo.data.motivo ?? null,
      updated_at: agora,
    })
    .eq("organization_id", auth.org.orgId)
    .eq("id", id)
    .eq("status", "pendente")
    .select(
      "id, tipo, titulo, lead_id, valor_cents, status, decidido_por_user_id, decidido_em, motivo_decisao",
    )
    .maybeSingle();
  if (error) {
    return fail("internal_error", "Não foi possível registrar a decisão.", 500, { requestId });
  }
  if (!data) {
    return fail("conflict", "Esta decisão já foi respondida ou não existe.", 409, { requestId });
  }

  if (data.lead_id) {
    const rotulo =
      ROTULO_DO_TIPO_DE_DECISAO[data.tipo as keyof typeof ROTULO_DO_TIPO_DE_DECISAO] ?? data.tipo;
    await registrarNotaNoLead(db, {
      organizationId: auth.org.orgId,
      leadId: data.lead_id,
      tipo: ATIVIDADE_DECISAO_SOLAR,
      texto: `${rotulo} ${data.status === "aprovada" ? "aprovada" : "recusada"}: ${data.titulo}${corpo.data.motivo ? ` — ${corpo.data.motivo}` : ""}`,
      atorUserId: auth.user.id,
      payload: {
        decisao_id: data.id,
        tipo: data.tipo,
        status: data.status,
        valor_cents: data.valor_cents,
      },
    });
  }

  void audit({
    action: "solar.decisao_decidida",
    actorUserId: auth.user.id,
    organizationId: auth.org.orgId,
    resourceType: "solar_decisoes",
    resourceId: data.id,
    requestId,
    metadata: { tipo: data.tipo, status: data.status, lead_id: data.lead_id },
  });
  return ok(data, { requestId });
}
