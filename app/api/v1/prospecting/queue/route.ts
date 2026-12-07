/**
 * GET /api/v1/prospecting/queue — a LISTA da Fila B2B para a tela da fila.
 *
 * Leitura pura: o que está esperando, o que travou, o que foi enviado — por
 * tenant e por campanha, com contagens por estado e filtros. O `organization_id`
 * vem da autorização, nunca do pedido (o pool é service role e bypassa o RLS).
 * O papel e o escopo são os da leitura da prospecção (`admin`, `mcp:read`):
 * a fila é dado operacional da org, e o token de leitura que já lê a
 * prospecção lê a fila também.
 */
import { randomUUID } from "node:crypto";
import { type NextRequest } from "next/server";

import { resolveAuthDual } from "@/lib/api/auth-dual";
import { fail, ok } from "@/lib/api/wrappers";
import { getRequestPool } from "@/lib/agent-engine/db/request-pool";
import {
  filtrosDaFilaB2BSchema,
  listarItensDaFilaB2B,
} from "@/lib/prospecting/fila-b2b-leitura";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

export async function GET(req: NextRequest) {
  const requestId = randomUUID();
  const auth = await resolveAuthDual(req, {
    requestId,
    resource: "prospecting",
    role: "admin",
    scope: "mcp:read",
  });
  if (!auth.ok) return auth.response;

  const parsed = filtrosDaFilaB2BSchema.safeParse(
    Object.fromEntries(req.nextUrl.searchParams),
  );
  if (!parsed.success)
    return fail("validation_failed", "Confira os filtros: estado, origem, tenant, campanha e paginação.", 422, {
      requestId,
      headers,
    });

  try {
    const resultado = await listarItensDaFilaB2B(getRequestPool(), auth.organizationId, parsed.data);
    return ok(resultado, { requestId, headers });
  } catch {
    return fail("internal_error", "Não foi possível carregar a fila. Tente novamente.", 500, {
      requestId,
      headers,
    });
  }
}
