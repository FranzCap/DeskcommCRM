import { randomUUID } from "node:crypto";
import { type NextRequest } from "next/server";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { lerPermissoes, permissoesSchema, serializarPermissoes } from "@/lib/solar/permissoes";
import { gravarChaveSolar, lerSettingsDaOrg } from "@/lib/solar/servidor";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * GET/PUT /api/v1/solar/permissoes — o que o robô pode sozinho, pergunta
 * antes ou não pode. Mora em `organizations.settings.solar.permissoes`;
 * a régua de leitura é `lib/solar/permissoes.ts` (a mesma que o agente usa).
 */
export async function GET() {
  const requestId = randomUUID();
  const auth = await requireRole("viewer", { requestId, resource: "solar_permissoes" });
  if (!auth.ok) return auth.response;
  const linha = await lerSettingsDaOrg(createAdminClient(), auth.org.orgId);
  if (!linha) return fail("not_found", "Empresa não encontrada.", 404, { requestId });
  return ok(lerPermissoes(linha.settings), { requestId });
}

export async function PUT(req: NextRequest) {
  const requestId = randomUUID();
  const suporteNegado = await requireSupportWrite();
  if (suporteNegado) return suporteNegado;
  const auth = await requireRole("admin", { requestId, resource: "solar_permissoes" });
  if (!auth.ok) return auth.response;

  const corpo = permissoesSchema.safeParse(await req.json().catch(() => null));
  if (!corpo.success) {
    return fail("validation_error", "Permissões inválidas.", 400, {
      requestId,
      details: corpo.error.flatten(),
    });
  }

  const db = createAdminClient();
  const gravou = await gravarChaveSolar(
    db,
    auth.org.orgId,
    "permissoes",
    serializarPermissoes(corpo.data),
  );
  if (!gravou) {
    return fail("internal_error", "Não foi possível salvar as permissões.", 500, { requestId });
  }

  void audit({
    action: "solar.permissoes_atualizadas",
    actorUserId: auth.user.id,
    organizationId: auth.org.orgId,
    resourceType: "organizations",
    resourceId: auth.org.orgId,
    requestId,
    metadata: { jeito: corpo.data.jeito },
  });
  return ok(corpo.data, { requestId });
}
