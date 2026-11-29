import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { autorizaCron } from "@/lib/auth/cron-auth";
import { validateBearerToken, McpAuthError } from "@/lib/mcp/auth";
import { ok, fail } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { getRequestPool } from "@/lib/agent-engine/db/request-pool";
import { enfileirarItemFilaB2B } from "@/lib/prospecting/fila-b2b-store";
import { podeIngerirSuperadminPendente } from "@/lib/prospecting/fila-b2b-regras";

export const dynamic = "force-dynamic";

const ingestItemSchema = z.object({
  organizationId: z.string().uuid(),
  tenantId: z.number().int().positive(),
  leadId: z.string().min(1),
  origin: z.enum(["site_gerado", "hunter_b2b", "superadmin_pendente"]),
  reference: z.string().min(1),
  campaignId: z.string().uuid().nullable().optional(),
  channelSessionId: z.string().nullable().optional(),
  agentId: z.string().nullable().optional(),
  contactId: z.string().nullable().optional(),
  conversationId: z.string().nullable().optional(),
  siteUrl: z.string().url().nullable().optional(),
  superadminPendenteSignificado: z.enum(["nao_contatado", "aguardando_resposta"]).optional(),
});

const ingestBodySchema = z.object({
  items: z.array(ingestItemSchema).min(1).max(500),
});

/**
 * Autenticação da ingestão da fila:
 * - Modo A (Interno / Job / Script local): cabeçalho INTERNAL_CRON_SECRET / INTERNAL_SECRET via autorizaCron
 *   NUNCA resolve organization_id a partir do corpo: exige cabeçalho x-organization-id de fonte confiável.
 * - Modo B (Integração Externa / API): cabeçalho `Authorization: Bearer dsk_...` via validateBearerToken
 *   Resolve organizationId da linha do token no banco.
 */
async function autenticarIngestao(
  req: NextRequest,
): Promise<
  | { ok: true; modo: "interno"; organizationId: string }
  | { ok: true; modo: "externo"; organizationId: string; apiTokenId: string }
  | { ok: false; status: number; message: string }
> {
  if (autorizaCron(req)) {
    const trustedOrgHeader = req.headers.get("x-organization-id") ?? req.headers.get("x-trusted-organization-id");
    if (!trustedOrgHeader) {
      return {
        ok: false,
        status: 400,
        message: "No modo interno (cron secret), o cabeçalho x-organization-id é obrigatório de fonte confiável.",
      };
    }
    const uuidRx = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRx.test(trustedOrgHeader)) {
      return {
        ok: false,
        status: 400,
        message: "Cabeçalho x-organization-id inválido.",
      };
    }
    return { ok: true, modo: "interno", organizationId: trustedOrgHeader.toLowerCase() };
  }

  const authHeader = req.headers.get("authorization");
  if (!authHeader) {
    return { ok: false, status: 401, message: "Credencial ausente. Requer cron secret interno ou Bearer dsk_." };
  }

  try {
    const authRes = await validateBearerToken(authHeader);
    return { ok: true, modo: "externo", organizationId: authRes.organizationId, apiTokenId: authRes.apiTokenId };
  } catch (err) {
    if (err instanceof McpAuthError) {
      return { ok: false, status: err.httpStatus, message: err.message };
    }
    return { ok: false, status: 401, message: "Token inválido ou não autorizado." };
  }
}

export async function POST(req: NextRequest) {
  const requestId = randomUUID();
  const auth = await autenticarIngestao(req);
  if (!auth.ok) {
    return fail("unauthorized", auth.message, auth.status, { requestId });
  }

  const rawBody = await req.json().catch(() => null);
  const parsed = ingestBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return fail("validation_error", "Payload de ingestão inválido.", 400, {
      requestId,
      details: parsed.error.issues,
    });
  }

  const pool = getRequestPool();
  let created = 0;
  let skipped = 0;
  const results: Array<{ leadId: string; origin: string; created: boolean; reason?: string }> = [];

  for (const item of parsed.data.items) {
    // A organização do item DEVE coincidir com a organização autenticada (token ou header confiável)
    if (item.organizationId.toLowerCase() !== auth.organizationId.toLowerCase()) {
      skipped++;
      results.push({
        leadId: item.leadId,
        origin: item.origin,
        created: false,
        reason: "organization_id_mismatch_with_auth",
      });
      continue;
    }

    if (
      item.origin === "superadmin_pendente" &&
      !podeIngerirSuperadminPendente(item.superadminPendenteSignificado ?? "aguardando_resposta")
    ) {
      skipped++;
      results.push({
        leadId: item.leadId,
        origin: item.origin,
        created: false,
        reason: "superadmin_pendente_aguardando_resposta",
      });
      continue;
    }

    const res = await enfileirarItemFilaB2B(pool, {
      ...item,
      requestId,
    });
    if (res.created) created++;
    else skipped++;
    results.push({
      leadId: item.leadId,
      origin: item.origin,
      created: res.created,
      reason: res.reason,
    });
  }

  if (created > 0) {
    void audit({
      action: "prospecting.changed",
      organizationId: auth.organizationId,
      actorApiTokenId: auth.modo === "externo" ? auth.apiTokenId : null,
      resourceType: "prospecting_queue_items",
      requestId,
      metadata: {
        origem_modo: auth.modo,
        created,
        skipped,
        total_solicitado: parsed.data.items.length,
      },
    });
  }

  return ok({ created, skipped, results }, { requestId });
}
