/**
 * GET /api/v1/prospecting/queue/[id] — o DETALHE de um item da Fila B2B.
 *
 * O item com a trilha de eventos dele (criado, reservado, enviado, falhou…):
 * é o que diz por que um item está onde está — tentativas, erro da última
 * tentativa e o que aconteceu antes. Item de outra org é 404, igual a
 * inexistente: a leitura não confirma nem nega o que não é da org.
 */
import { randomUUID } from "node:crypto";
import { type NextRequest } from "next/server";

import { resolveAuthDual } from "@/lib/api/auth-dual";
import { fail, ok } from "@/lib/api/wrappers";
import { getRequestPool } from "@/lib/agent-engine/db/request-pool";
import { lerItemDaFilaB2B } from "@/lib/prospecting/fila-b2b-leitura";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

type RouteCtx = { params: Promise<{ id: string }> };

const UUID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(req: NextRequest, ctx: RouteCtx) {
  const requestId = randomUUID();
  const auth = await resolveAuthDual(req, {
    requestId,
    resource: "prospecting",
    role: "admin",
    scope: "mcp:read",
  });
  if (!auth.ok) return auth.response;

  const { id } = await ctx.params;
  if (!UUID_RX.test(id))
    return fail("validation_failed", "Identificador do item inválido.", 422, {
      requestId,
      headers,
    });

  try {
    const detalhe = await lerItemDaFilaB2B(getRequestPool(), auth.organizationId, id);
    if (!detalhe)
      return fail("not_found", "Item da fila não encontrado.", 404, { requestId, headers });
    return ok(detalhe, { requestId, headers });
  } catch {
    return fail("internal_error", "Não foi possível carregar o item da fila. Tente novamente.", 500, {
      requestId,
      headers,
    });
  }
}
