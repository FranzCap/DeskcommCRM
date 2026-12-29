import { randomUUID } from "node:crypto";
import { type NextRequest } from "next/server";
import { z } from "zod";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import {
  falhaDaEscritaDePlatformAdmin,
  requirePlatformAdmin,
  requirePlatformAdminEscrita,
} from "@/lib/auth/requirePlatformAdmin";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";

const COLUNAS = "id, organization_id, autor_kind, autor_user_id, corpo, lida_em, created_at";
const querySchema = z.object({ organization_id: z.string().uuid() });
const enviarSchema = z
  .object({ organization_id: z.string().uuid(), corpo: z.string().trim().min(1).max(4000) })
  .strict();

/**
 * GET/POST /api/v1/admin/solar/operacao?organization_id= — o lado da
 * operação no chat de UMA empresa (o outro lado é /api/v1/solar/operacao).
 * Platform admin lê; escrever exige scope full.
 */
export async function GET(req: NextRequest) {
  const requestId = randomUUID();
  try {
    await requirePlatformAdmin();
  } catch (err) {
    return falhaDaEscritaDePlatformAdmin(err, requestId);
  }
  const query = querySchema.safeParse(Object.fromEntries(req.nextUrl.searchParams));
  if (!query.success) return fail("validation_error", "Informe a empresa.", 400, { requestId });

  const { data, error } = await createAdminClient()
    .from("solar_operacao_mensagens")
    .select(COLUNAS)
    .eq("organization_id", query.data.organization_id)
    .order("created_at", { ascending: false })
    .limit(200);
  if (error)
    return fail("internal_error", "Não foi possível abrir a conversa.", 500, { requestId });
  return ok([...(data ?? [])].reverse(), { requestId });
}

export async function POST(req: NextRequest) {
  const requestId = randomUUID();
  const suporteNegado = await requireSupportWrite();
  if (suporteNegado) return suporteNegado;
  let ctx: Awaited<ReturnType<typeof requirePlatformAdminEscrita>>;
  try {
    ctx = await requirePlatformAdminEscrita();
  } catch (err) {
    return falhaDaEscritaDePlatformAdmin(err, requestId);
  }

  const corpo = enviarSchema.safeParse(await req.json().catch(() => null));
  if (!corpo.success) return fail("validation_error", "Mensagem inválida.", 400, { requestId });

  const db = createAdminClient();
  const { data: org } = await db
    .from("organizations")
    .select("id")
    .eq("id", corpo.data.organization_id)
    .maybeSingle();
  if (!org) return fail("not_found", "Empresa não encontrada.", 404, { requestId });

  const { data, error } = await db
    .from("solar_operacao_mensagens")
    .insert({
      organization_id: corpo.data.organization_id,
      autor_kind: "operacao",
      autor_user_id: ctx.user.id,
      corpo: corpo.data.corpo,
    })
    .select(COLUNAS)
    .single();
  if (error || !data) {
    return fail("internal_error", "Não foi possível enviar a mensagem.", 500, { requestId });
  }

  void audit({
    action: "solar.operacao_mensagem_enviada",
    actorUserId: ctx.user.id,
    organizationId: corpo.data.organization_id,
    resourceType: "solar_operacao_mensagens",
    resourceId: data.id,
    requestId,
    actingAsPlatformAdmin: true,
    metadata: { autor_kind: "operacao" },
  });
  return ok(data, { status: 201, requestId });
}
