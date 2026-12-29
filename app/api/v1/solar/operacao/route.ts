import { randomUUID } from "node:crypto";
import { type NextRequest } from "next/server";
import { z } from "zod";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";

const COLUNAS = "id, autor_kind, autor_user_id, corpo, lida_em, created_at";

const enviarSchema = z.object({ corpo: z.string().trim().min(1).max(4000) }).strict();

/**
 * GET/POST /api/v1/solar/operacao — chat da empresa com a operação, separado
 * por empresa (`solar_operacao_mensagens`). Não é o WhatsApp do lead e não
 * mistura cliente. Senha e código nunca entram aqui: acesso a sistema
 * externo mora em `/app/solar/acessos`, cifrado.
 */
export async function GET() {
  const requestId = randomUUID();
  const auth = await requireRole("viewer", { requestId, resource: "solar_operacao" });
  if (!auth.ok) return auth.response;
  const db = createAdminClient();
  const { data, error } = await db
    .from("solar_operacao_mensagens")
    .select(COLUNAS)
    .eq("organization_id", auth.org.orgId)
    .order("created_at", { ascending: false })
    .limit(200);
  if (error) {
    return fail("internal_error", "Não foi possível abrir a conversa com a operação.", 500, {
      requestId,
    });
  }
  return ok([...(data ?? [])].reverse(), { requestId });
}

export async function POST(req: NextRequest) {
  const requestId = randomUUID();
  const suporteNegado = await requireSupportWrite();
  if (suporteNegado) return suporteNegado;
  const auth = await requireRole("agent", { requestId, resource: "solar_operacao" });
  if (!auth.ok) return auth.response;

  const corpo = enviarSchema.safeParse(await req.json().catch(() => null));
  if (!corpo.success) {
    return fail("validation_error", "Mensagem inválida.", 400, { requestId });
  }

  const db = createAdminClient();
  const { data, error } = await db
    .from("solar_operacao_mensagens")
    .insert({
      organization_id: auth.org.orgId,
      autor_kind: "empresa",
      autor_user_id: auth.user.id,
      corpo: corpo.data.corpo,
    })
    .select(COLUNAS)
    .single();
  if (error || !data) {
    return fail("internal_error", "Não foi possível enviar a mensagem.", 500, { requestId });
  }

  void audit({
    action: "solar.operacao_mensagem_enviada",
    actorUserId: auth.user.id,
    organizationId: auth.org.orgId,
    resourceType: "solar_operacao_mensagens",
    resourceId: data.id,
    requestId,
    metadata: { autor_kind: "empresa" },
  });
  return ok(data, { status: 201, requestId });
}
