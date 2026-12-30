import { randomUUID } from "node:crypto";
import { type NextRequest } from "next/server";
import { z } from "zod";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";

const COLUNAS_SEGURAS =
  "id, sistema, rotulo, url, usuario, senha_last4, status, criado_por_user_id, revogado_por_user_id, revogado_em, created_at, updated_at";

const acaoSchema = z.object({ acao: z.enum(["conectar", "revogar"]) }).strict();

/**
 * PATCH /api/v1/solar/acessos/[id] — conectar (a operação provou que entra)
 * ou revogar. Revogar APAGA a senha cifrada na mesma escrita; a constraint
 * do banco recusa acesso revogado com senha guardada.
 */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const requestId = randomUUID();
  const suporteNegado = await requireSupportWrite();
  if (suporteNegado) return suporteNegado;
  const auth = await requireRole("manager", { requestId, resource: "solar_acessos" });
  if (!auth.ok) return auth.response;

  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) {
    return fail("not_found", "Acesso não encontrado.", 404, { requestId });
  }
  const corpo = acaoSchema.safeParse(await req.json().catch(() => null));
  if (!corpo.success) return fail("validation_error", "Ação inválida.", 400, { requestId });

  const db = createAdminClient();
  const agora = new Date().toISOString();
  const mudanca =
    corpo.data.acao === "revogar"
      ? {
          status: "revogado",
          senha_encrypted: null,
          senha_iv: null,
          senha_tag: null,
          senha_last4: null,
          revogado_por_user_id: auth.user.id,
          revogado_em: agora,
          updated_at: agora,
        }
      : { status: "conectado", updated_at: agora };

  let q = db
    .from("solar_acessos_externos")
    .update(mudanca)
    .eq("organization_id", auth.org.orgId)
    .eq("id", id);
  // Conectar só a partir de pendente; revogar, de qualquer estado vivo.
  q = corpo.data.acao === "conectar" ? q.eq("status", "pendente") : q.neq("status", "revogado");
  const { data, error } = await q.select(COLUNAS_SEGURAS).maybeSingle();
  if (error)
    return fail("internal_error", "Não foi possível atualizar o acesso.", 500, { requestId });
  if (!data) {
    return fail("conflict", "Este acesso já mudou de estado ou não existe.", 409, { requestId });
  }

  await db.from("solar_acessos_externos_registros").insert({
    organization_id: auth.org.orgId,
    acesso_id: data.id,
    quem_user_id: auth.user.id,
    quem_kind: "empresa",
    o_que: corpo.data.acao === "revogar" ? "revogou" : "conectou",
    detalhe: data.sistema,
  });

  void audit({
    action:
      corpo.data.acao === "revogar"
        ? "solar.acesso_externo_revogado"
        : "solar.acesso_externo_conectado",
    actorUserId: auth.user.id,
    organizationId: auth.org.orgId,
    resourceType: "solar_acessos_externos",
    resourceId: data.id,
    requestId,
    metadata: { sistema: data.sistema },
  });
  return ok(data, { requestId });
}
