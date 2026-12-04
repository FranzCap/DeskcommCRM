/**
 * SYNC DE CONFIG DO ADMIN FRALIB → CRM.
 *
 * `POST /api/v1/tenants/[tenantId]/settings/sync`
 *
 * O admin da FraLib empurra a config do tenant quando ele salva (evento na
 * gravação do `PUT /sdr-config`); o CRM guarda a cópia por tenant e aplica os
 * knobs (janela/ritmo/domingo/resposta em `channel_knobs`, teto/follow-up e
 * liga/desliga na campanha). O agente e a fila leem a cópia — nunca o banco
 * da FraLib direto.
 *
 * Auth: header `X-Fralib-Sync-Token` = `FRALIB_SYNC_TOKEN` (mesmo valor nas
 * envs dos dois lados, no deploy). Sem token, token errado ou token curto
 * demais no servidor → 401 e NADA aplicado. Tenant desconhecido (sem fonte
 * de fila) → 404 e NADA aplicado (fail-closed).
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";

import { fail, ok } from "@/lib/api/wrappers";
import { aplicarSyncFralib, SyncFralibError } from "@/lib/prospecting/aplicar-sync-fralib";
import { schemaSyncFralib } from "@/lib/prospecting/tenant-config-fralib";
import { getRequestPool } from "@/lib/agent-engine/db/request-pool";
import { checkRateLimit } from "@/lib/ai/dispatcher/rate-limit";
import { audit } from "@/lib/audit";
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";

const RATE_LIMIT_PER_MIN = 30;

function tokenConfere(recebido: string | null): boolean {
  const esperado = env.FRALIB_SYNC_TOKEN ?? "";
  if (!recebido || esperado.length < 32) return false;
  const a = Buffer.from(recebido);
  const b = Buffer.from(esperado);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ tenantId: string }> },
): Promise<Response> {
  const requestId = randomUUID();
  const { tenantId } = await ctx.params;
  const tenantDoPath = Number(tenantId);
  if (!Number.isInteger(tenantDoPath) || tenantDoPath <= 0) {
    return fail("not_found", "tenant desconhecido", 404, { requestId });
  }

  const rl = await checkRateLimit(`fralib_sync:${tenantDoPath}`, RATE_LIMIT_PER_MIN, 60);
  if (!rl.allowed) {
    return fail("rate_limited", "Too many requests.", 429, {
      requestId,
      headers: { "Retry-After": "60" },
    });
  }

  if (!tokenConfere(req.headers.get("X-Fralib-Sync-Token"))) {
    return fail("unauthenticated", "token de sync inválido", 401, { requestId });
  }

  let corpo: unknown;
  try {
    corpo = await req.json();
  } catch {
    return fail("invalid_request", "invalid_json", 400, { requestId });
  }
  const parsed = schemaSyncFralib.safeParse(corpo);
  if (!parsed.success) {
    return fail("invalid_request", "payload de sync inválido", 400, {
      requestId,
      details: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
  }
  if (parsed.data.tenant_id !== tenantDoPath) {
    return fail("invalid_request", "tenant_id do corpo diverge do path", 400, { requestId });
  }

  try {
    const resultado = await aplicarSyncFralib(getRequestPool(), parsed.data);
    await audit({
      action: "fralib.tenant_settings_sync",
      organizationId: resultado.organizationId,
      resourceType: "tenant",
      // `resource_id` é uuid: o tenant da FraLib é int, então vai nulo e o
      // identificador natural fica no metadata (cerca
      // `audit-resource-id-e-uuid.test.ts`).
      resourceId: null,
      requestId,
      metadata: { tenant_id: tenantDoPath, aplicado: resultado.aplicado },
    }).catch(() => {});
    return ok(
      {
        tenant_id: tenantDoPath,
        organization_id: resultado.organizationId,
        aplicado: resultado.aplicado,
      },
      { requestId },
    );
  } catch (err) {
    if (err instanceof SyncFralibError) {
      logger.warn("[sync-fralib] sync recusado — nada aplicado", {
        tenant_id: tenantDoPath,
        request_id: requestId,
        code: err.code,
      });
      return fail(
        err.code === "tenant_desconhecido" ? "not_found" : "invalid_request",
        err.message,
        err.status,
        {
          requestId,
        },
      );
    }
    logger.error("[sync-fralib] falha ao aplicar o sync", {
      tenant_id: tenantDoPath,
      request_id: requestId,
      error: err instanceof Error ? err.message : String(err),
    });
    return fail("internal_error", "falha ao aplicar o sync", 500, { requestId });
  }
}
