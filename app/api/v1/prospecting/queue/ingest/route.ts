import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { autorizaCron } from "@/lib/auth/cron-auth";
import { resolveAuthDual, tetoDeEscritaDoToken } from "@/lib/api/auth-dual";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { ok, fail } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { getRequestPool } from "@/lib/agent-engine/db/request-pool";
import { enfileirarItemFilaB2B } from "@/lib/prospecting/fila-b2b-store";

export const dynamic = "force-dynamic";

const ingestItemSchema = z.object({
  organizationId: z.string().uuid(),
  tenantId: z.number().int().positive(),
  leadId: z.string().min(1),
  // As origens válidas da fila (o mesmo trio de `OrigemFilaB2B`): sem a
  // origem nova aqui, a ingestão HTTP recusaria o indicado com 400 mesmo com
  // o tipo, os CHECKs e o validador aceitando.
  origin: z.enum(["site_gerado", "hunter_b2b", "contato_indicado"]),
  reference: z.string().min(1),
  campaignId: z.string().uuid().nullable().optional(),
  channelSessionId: z.string().nullable().optional(),
  agentId: z.string().nullable().optional(),
  contactId: z.string().nullable().optional(),
  conversationId: z.string().nullable().optional(),
  siteUrl: z.string().url().nullable().optional(),
  // Lead FraLib: com o id, o nascimento carimba external_id +
  // fralib_lead_id no card (sem isso o item estaciona sem_identidade_lead).
  fralibLeadId: z.string().min(1).max(128).nullable().optional(),
});

const ingestBodySchema = z.object({
  items: z.array(ingestItemSchema).min(1).max(500),
});

/**
 * Autenticação da ingestão da fila:
 * - Modo A (Interno / Job / Script local): cabeçalho INTERNAL_CRON_SECRET / INTERNAL_SECRET via autorizaCron
 *   NUNCA resolve organization_id a partir do corpo: exige cabeçalho x-organization-id de fonte confiável.
 * - Modo B (Integração Externa / API): cabeçalho `Authorization: Bearer dsk_...` via resolveAuthDual
 *   Resolve organizationId da linha do token no banco via portão oficial da arquitetura.
 */
export async function POST(req: NextRequest) {
  const support = await requireSupportWrite();
  if (support) return support;

  const requestId = randomUUID();

  let organizationId: string;
  let actorApiTokenId: string | null = null;
  let modo: "interno" | "externo";

  if (autorizaCron(req)) {
    const trustedOrgHeader = req.headers.get("x-organization-id") ?? req.headers.get("x-trusted-organization-id");
    if (!trustedOrgHeader) {
      return fail(
        "missing_trusted_org",
        "No modo interno (cron secret), o cabeçalho x-organization-id é obrigatório de fonte confiável.",
        400,
        { requestId },
      );
    }
    const uuidRx = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRx.test(trustedOrgHeader)) {
      return fail("invalid_trusted_org", "Cabeçalho x-organization-id inválido.", 400, { requestId });
    }
    organizationId = trustedOrgHeader.toLowerCase();
    modo = "interno";
  } else {
    const authz = await resolveAuthDual(req, {
      requestId,
      resource: "prospecting",
      role: "agent",
      scope: "mcp:write",
    });
    if (!authz.ok) {
      return authz.response;
    }

    const teto = await tetoDeEscritaDoToken(authz, "prospecting", requestId);
    if (teto) return teto;

    if (authz.via === "session") {
      return fail(
        "forbidden",
        "Ingestão permitida somente por token dsk_ ou cron interno.",
        403,
        { requestId },
      );
    }

    organizationId = authz.organizationId.toLowerCase();
    actorApiTokenId = authz.apiTokenId ?? null;
    modo = "externo";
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
    if (item.organizationId.toLowerCase() !== organizationId) {
      skipped++;
      results.push({
        leadId: item.leadId,
        origin: item.origin,
        created: false,
        reason: "organization_id_mismatch_with_auth",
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
      organizationId,
      actorApiTokenId,
      resourceType: "prospecting_queue_items",
      requestId,
      metadata: {
        origem_modo: modo,
        created,
        skipped,
        total_solicitado: parsed.data.items.length,
      },
    });
  }

  return ok({ created, skipped, results }, { requestId });
}
