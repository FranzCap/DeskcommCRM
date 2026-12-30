import { randomUUID } from "node:crypto";
import { type NextRequest } from "next/server";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { escolherHorarioLivre, lerRegrasDeVisita, regrasDeVisitaSchema } from "@/lib/solar/agenda";
import { gravarChaveSolar, lerSettingsDaOrg } from "@/lib/solar/servidor";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * GET/PUT /api/v1/solar/agenda — as regras de visita do robô (dias,
 * horários, deslocamento, teto por dia) em `settings.solar.agenda_visitas`.
 * Os compromissos continuam em `calendar_appointments` e a grade é
 * `/app/agenda`; o GET devolve também o próximo horário livre calculado
 * sobre os compromissos reais, para a tela provar a regra na hora.
 */
export async function GET() {
  const requestId = randomUUID();
  const auth = await requireRole("viewer", { requestId, resource: "solar_agenda" });
  if (!auth.ok) return auth.response;
  const db = createAdminClient();
  const linha = await lerSettingsDaOrg(db, auth.org.orgId);
  if (!linha) return fail("not_found", "Empresa não encontrada.", 404, { requestId });
  const regras = lerRegrasDeVisita(linha.settings);

  const agora = new Date();
  const horizonte = new Date(agora.getTime() + 15 * 24 * 60 * 60 * 1000).toISOString();
  const { data: compromissos, error } = await db
    .from("calendar_appointments")
    .select("starts_at, ends_at, status")
    .eq("organization_id", auth.org.orgId)
    .gte("ends_at", agora.toISOString())
    .lte("starts_at", horizonte)
    .limit(500);
  if (error) {
    return fail("internal_error", "Não foi possível ler a agenda.", 500, { requestId });
  }
  const ocupados = (compromissos ?? [])
    .filter((c) => c.status !== "cancelled" && c.status !== "cancelado")
    .map((c) => ({ inicio: c.starts_at as string, fim: c.ends_at as string }));

  return ok(
    {
      regras,
      proximo_horario_livre: escolherHorarioLivre({ agora, regras, ocupados }),
      compromissos_no_horizonte: ocupados.length,
    },
    { requestId },
  );
}

export async function PUT(req: NextRequest) {
  const requestId = randomUUID();
  const suporteNegado = await requireSupportWrite();
  if (suporteNegado) return suporteNegado;
  const auth = await requireRole("admin", { requestId, resource: "solar_agenda" });
  if (!auth.ok) return auth.response;

  const corpo = regrasDeVisitaSchema.safeParse(await req.json().catch(() => null));
  if (!corpo.success) {
    return fail("validation_error", "Regras de visita inválidas.", 400, {
      requestId,
      details: corpo.error.flatten(),
    });
  }

  const regras = { ...corpo.data, dias: [...new Set(corpo.data.dias)].sort() };
  const gravou = await gravarChaveSolar(
    createAdminClient(),
    auth.org.orgId,
    "agenda_visitas",
    regras,
  );
  if (!gravou) {
    return fail("internal_error", "Não foi possível salvar as regras.", 500, { requestId });
  }

  void audit({
    action: "solar.agenda_visitas_atualizada",
    actorUserId: auth.user.id,
    organizationId: auth.org.orgId,
    resourceType: "organizations",
    resourceId: auth.org.orgId,
    requestId,
    metadata: { dias: regras.dias, teto_por_dia: regras.teto_por_dia },
  });
  return ok({ regras }, { requestId });
}
