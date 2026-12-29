import { randomUUID } from "node:crypto";
import { type NextRequest } from "next/server";
import { z } from "zod";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { registrarNotaNoLead } from "@/lib/solar/servidor";
import {
  ATIVIDADE_FINANCIAMENTO_SOLAR,
  ROTULO_DO_STATUS_DO_FINANCIAMENTO,
  STATUS_DO_FINANCIAMENTO,
} from "@/lib/solar/vocabulario";
import { createAdminClient } from "@/lib/supabase/admin";

const COLUNAS =
  "id, lead_id, contact_id, portal, status, protocolo, valor_cents, parcela_cents, parcelas, motivo_negativa, enviado_em, decidido_em, criado_por_user_id, created_at, updated_at";

const atualizarSchema = z
  .object({
    status: z.enum(STATUS_DO_FINANCIAMENTO).optional(),
    protocolo: z.string().trim().max(120).nullable().optional(),
    valor_cents: z.number().int().min(0).nullable().optional(),
    parcela_cents: z.number().int().min(0).nullable().optional(),
    parcelas: z.number().int().min(1).max(360).nullable().optional(),
    motivo_negativa: z.string().trim().max(1000).nullable().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "Nada para atualizar." });

/**
 * PATCH /api/v1/solar/financiamentos/[id] — mudança de status registra
 * evento (`solar_financiamentos_eventos`), nota na timeline do lead e
 * auditoria. Simulação nunca é aprovação: quem muda o status é quem tem a
 * resposta da financeira.
 */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const requestId = randomUUID();
  const suporteNegado = await requireSupportWrite();
  if (suporteNegado) return suporteNegado;
  const auth = await requireRole("agent", { requestId, resource: "solar_financiamentos" });
  if (!auth.ok) return auth.response;

  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) {
    return fail("not_found", "Financiamento não encontrado.", 404, { requestId });
  }
  const corpo = atualizarSchema.safeParse(await req.json().catch(() => null));
  if (!corpo.success) return fail("validation_error", "Atualização inválida.", 400, { requestId });

  const db = createAdminClient();
  const { data: atual } = await db
    .from("solar_financiamentos")
    .select(COLUNAS)
    .eq("organization_id", auth.org.orgId)
    .eq("id", id)
    .maybeSingle();
  if (!atual) return fail("not_found", "Financiamento não encontrado.", 404, { requestId });

  const agora = new Date().toISOString();
  const mudanca: Record<string, unknown> = { ...corpo.data, updated_at: agora };
  if (corpo.data.status && corpo.data.status !== atual.status) {
    if (corpo.data.status === "enviado" && !atual.enviado_em) mudanca.enviado_em = agora;
    if (["aprovado", "recusado", "assinado"].includes(corpo.data.status))
      mudanca.decidido_em = agora;
  }

  const { data, error } = await db
    .from("solar_financiamentos")
    .update(mudanca)
    .eq("organization_id", auth.org.orgId)
    .eq("id", id)
    .select(COLUNAS)
    .single();
  if (error || !data) {
    return fail("internal_error", "Não foi possível atualizar o financiamento.", 500, {
      requestId,
    });
  }

  if (corpo.data.status && corpo.data.status !== atual.status) {
    await db.from("solar_financiamentos_eventos").insert({
      organization_id: auth.org.orgId,
      financiamento_id: data.id,
      status_anterior: atual.status,
      status_novo: data.status,
      ator_user_id: auth.user.id,
      motivo: corpo.data.motivo_negativa ?? null,
    });
    if (data.lead_id) {
      await registrarNotaNoLead(db, {
        organizationId: auth.org.orgId,
        leadId: data.lead_id,
        tipo: ATIVIDADE_FINANCIAMENTO_SOLAR,
        texto: `Financiamento no portal ${data.portal}: ${ROTULO_DO_STATUS_DO_FINANCIAMENTO[atual.status as keyof typeof ROTULO_DO_STATUS_DO_FINANCIAMENTO]} → ${ROTULO_DO_STATUS_DO_FINANCIAMENTO[data.status as keyof typeof ROTULO_DO_STATUS_DO_FINANCIAMENTO]}${data.protocolo ? ` (protocolo ${data.protocolo})` : ""}${data.status === "recusado" && corpo.data.motivo_negativa ? ` — ${corpo.data.motivo_negativa}` : ""}.`,
        atorUserId: auth.user.id,
        payload: { financiamento_id: data.id, de: atual.status, para: data.status },
      });
    }
  }

  void audit({
    action: "solar.financiamento_status",
    actorUserId: auth.user.id,
    organizationId: auth.org.orgId,
    resourceType: "solar_financiamentos",
    resourceId: data.id,
    requestId,
    metadata: { lead_id: data.lead_id, de: atual.status, para: data.status },
  });
  return ok(data, { requestId });
}
