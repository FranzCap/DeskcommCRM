/**
 * POST /api/v1/webhooks/email/resend — o retorno do provedor de envio.
 *
 * O bounce (e a entrega) só voltam por aqui: o aceite do servidor prova que
 * o e-mail saiu, e este webhook prova que chegou — ou que não chegou. Sem
 * ele, um endereço inexistente ficaria `aceito` para sempre.
 *
 * A rota é pública na borda (`/api/v1/webhooks/` está em
 * `lib/auth/public-paths.ts`); a credencial é a assinatura Svix
 * (`svix-id`, `svix-timestamp`, `svix-signature`), conferida com o segredo
 * `RESEND_WEBHOOK_SECRET` da instalação. Sem segredo configurado, 503 —
 * webhook sem segredo é porta aberta, e falhar fechado aqui não cala envio
 * nenhum. Assinatura inválida é 401; corpo torto, 400.
 *
 * A correspondência é pelo `email_id` do evento → `provider_message_id` da
 * linha de entrega. Evento sem linha correspondente, ou de tipo que não diz
 * nada sobre entrega (abertura, clique, `email.sent`), devolve 200 com
 * `aplicado: false` — o provedor reentregaria um erro, e a mensagem não é
 * nossa. "Lido" não é prova (decisão do dono, 05/dez): abertura e clique
 * são ignorados de propósito.
 *
 * A atualização é idempotente: o provedor pode reentregar o mesmo evento, e
 * a segunda passada escreve o mesmo estado na mesma linha.
 */
import { randomUUID } from "node:crypto";

import type { NextRequest } from "next/server";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import {
  aplicarEventoDeEntrega,
  extrairEventoDeEntrega,
  verificarAssinaturaSvix,
} from "@/lib/email/webhook-de-entrega";
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Teto do corpo: evento de entrega é JSON curto; corpo maior é abuso, não evento. */
const LIMITE_DO_CORPO = 1_048_576;

/** A ação de auditoria de cada desfecho aplicado — só os ponteiros, sem endereço. */
const ACAO_DE_AUDITORIA = {
  entregue: "prospecting.email_entregue",
  devolvido: "prospecting.email_devolvido",
  reclamado: "prospecting.email_reclamado",
  adiado: "prospecting.email_adiado",
} as const;

export async function POST(req: NextRequest) {
  const requestId = randomUUID();
  const segredo = env.RESEND_WEBHOOK_SECRET;
  if (!segredo) {
    return fail("service_unavailable", "Webhook de entrega sem segredo configurado.", 503, {
      requestId,
    });
  }
  const corpo = await req.text();
  if (corpo.length > LIMITE_DO_CORPO) {
    return fail("validation_error", "Corpo maior que o permitido.", 413, { requestId });
  }
  const assinaturaOk = verificarAssinaturaSvix({
    segredo,
    id: req.headers.get("svix-id"),
    timestamp: req.headers.get("svix-timestamp"),
    assinatura: req.headers.get("svix-signature"),
    corpo,
  });
  if (!assinaturaOk) {
    return fail("unauthorized", "Assinatura do webhook inválida.", 401, { requestId });
  }
  let json: unknown;
  try {
    json = JSON.parse(corpo);
  } catch {
    return fail("validation_error", "Corpo inválido.", 400, { requestId });
  }
  const evento = extrairEventoDeEntrega(json);
  if (!evento) {
    return fail("validation_error", "Evento inválido.", 400, { requestId });
  }
  try {
    const aplicado = await aplicarEventoDeEntrega(createAdminClient(), evento);
    if (!aplicado.aplicado) {
      return ok({ recebido: true, aplicado: false, motivo: aplicado.motivo }, { requestId });
    }
    // Mutação de fora para dentro: a devolução e a entrega entram na
    // auditoria, como os outros webhooks de provedor — só os ponteiros.
    await audit({
      action: ACAO_DE_AUDITORIA[aplicado.status],
      actorUserId: null,
      organizationId: aplicado.organizationId,
      resourceType: "prospecting_email_envio",
      resourceId: aplicado.envioId,
      requestId,
      metadata: { actor_type: "webhook_source", provedor: "resend", status: aplicado.status },
    });
    return ok({ recebido: true, aplicado: true, status: aplicado.status }, { requestId });
  } catch (err) {
    logger.warn("[email] webhook de entrega: falha ao aplicar evento", {
      request_id: requestId,
      tipo: evento.tipo,
      error: err instanceof Error ? err.message : String(err),
    });
    return fail("service_unavailable", "Não foi possível registrar a entrega agora.", 503, {
      requestId,
    });
  }
}
