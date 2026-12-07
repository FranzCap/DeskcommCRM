/**
 * O WEBHOOK DE ENTREGA DE E-MAIL — como o bounce volta e onde fica registrado.
 *
 * ─── Por que existe ──────────────────────────────────────────────────────────
 *
 * O aceite do servidor (o `id` que o envio devolve) prova que o e-mail SAIU;
 * não prova que CHEGOU. O bounce — e a entrega — só voltam depois, pelo
 * webhook do provedor de envio. Sem ele, um endereço inexistente ficaria
 * `aceito` para sempre, e a fila continuaria mandando e-mail para um buraco.
 *
 * ─── O que é verificado, e o que é ignorado ─────────────────────────────────
 *
 * A rota é pública na borda (`/api/v1/webhooks/` já está em
 * `lib/auth/public-paths.ts`); a credencial é a assinatura Svix do
 * provedor (`svix-id`, `svix-timestamp`, `svix-signature`), conferida com o
 * segredo `RESEND_WEBHOOK_SECRET` da instalação. Sem segredo configurado, a
 * rota recusa tudo com 503 — webhook sem segredo é porta aberta, e falhar
 * fechado aqui não cala envio nenhum (o envio não depende do webhook).
 *
 * A correspondência é pelo `email_id` do evento → `provider_message_id` da
 * linha de entrega. Evento sem linha correspondente devolve 200 com
 * `ignored: true`: o provedor reentregaria um erro, e a mensagem não é nossa.
 *
 * "Lido" NÃO é prova (decisão do dono, 05/dez): `email.opened` e
 * `email.clicked` são ignorados — nem atualizam a linha, nem viram evento.
 * O mesmo vale para `email.sent`: o aceite já foi registrado no envio.
 *
 * ─── Limite conhecido ────────────────────────────────────────────────────────
 *
 * O segredo verificado aqui é o da PLATAFORMA. O envio pela conta Resend da
 * ORGANIZAÇÃO tem webhook próprio, com segredo próprio — o bounce dele só
 * passa a ser registrado quando a org configurar o webhook dela apontando
 * para esta rota e houver campo para guardar o segredo dela (pendência no
 * REGISTRO da peça). Envio por SMTP não tem webhook: o bounce volta para a
 * caixa de Return-Path do operador.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";

/** Tolerância do carimbo Svix: evento mais velho que isto é replay, não entrega. */
export const TOLERANCIA_DO_CARIMBO_MS = 5 * 60_000;

/** O estado que cada evento escreve na linha de entrega — `null` = ignorar. */
export type DesfechoDeEntrega =
  | { status: "entregue" }
  | { status: "devolvido"; motivo: string }
  | { status: "reclamado" }
  | { status: "adiado" };

/**
 * O desfecho de UM tipo de evento do provedor.
 *
 * Só os quatro que dizem algo sobre ENTREGA. `email.sent` (o aceite, que o
 * envio já registrou), `email.opened` e `email.clicked` voltam `null` — e é
 * de propósito que "lido" não muda nada aqui.
 */
export function desfechoDoEvento(
  tipo: string,
  motivo?: string | null,
): DesfechoDeEntrega | null {
  switch (tipo) {
    case "email.delivered":
      return { status: "entregue" };
    case "email.bounced":
      return { status: "devolvido", motivo: (motivo ?? "").trim() || "devolvido" };
    case "email.complained":
      return { status: "reclamado" };
    case "email.delivery_delayed":
      return { status: "adiado" };
    default:
      return null;
  }
}

/**
 * Confere a assinatura Svix do corpo cru.
 *
 * O segredo chega como o painel mostra (`whsec_<base64>`); o prefixo sai e o
 * resto é base64. O conteúdo assinado é `id.timestamp.corpo`, e a assinatura
 * pode trazer várias tentativas separadas por espaço (`v1,<base64> ...`).
 * Carimbo fora da tolerância é replay: recusa antes mesmo do HMAC.
 */
export function verificarAssinaturaSvix(args: {
  segredo: string;
  id: string | null;
  timestamp: string | null;
  assinatura: string | null;
  corpo: string;
  agora?: number;
}): boolean {
  const { segredo, id, timestamp, assinatura, corpo } = args;
  const agora = args.agora ?? Date.now();
  if (!segredo || !id || !timestamp || !assinatura) return false;
  const carimbo = Number(timestamp);
  if (!Number.isFinite(carimbo)) return false;
  if (Math.abs(agora - carimbo * 1000) > TOLERANCIA_DO_CARIMBO_MS) return false;
  const base64 = segredo.startsWith("whsec_") ? segredo.slice("whsec_".length) : segredo;
  let chave: Buffer;
  try {
    chave = Buffer.from(base64, "base64");
  } catch {
    return false;
  }
  if (chave.length === 0) return false;
  const esperado = createHmac("sha256", chave).update(`${id}.${timestamp}.${corpo}`).digest("base64");
  return assinatura
    .split(" ")
    .map((parte) => parte.trim())
    .filter((parte) => parte.startsWith("v1,"))
    .map((parte) => parte.slice(3))
    .some((candidato) => {
      const a = Buffer.from(candidato);
      const b = Buffer.from(esperado);
      return a.length === b.length && timingSafeEqual(a, b);
    });
}

/** O que o corpo do evento precisa ter para ser aplicado. */
export interface EventoDeEntregaRecebido {
  tipo: string;
  emailId: string | null;
  motivo?: string | null;
}

/**
 * Extrai o essencial do corpo do webhook, sem confiar na forma.
 *
 * O corpo da Resend é `{ type, data: { email_id, ... } }`; `data.bounce`
 * (quando há) carrega o motivo da devolução. Corpo torto devolve `null` —
 * quem chama responde 400 sem tocar no banco.
 */
export function extrairEventoDeEntrega(corpo: unknown): EventoDeEntregaRecebido | null {
  if (typeof corpo !== "object" || corpo === null) return null;
  const r = corpo as Record<string, unknown>;
  if (typeof r.type !== "string" || r.type.length === 0) return null;
  const data = r.data;
  if (typeof data !== "object" || data === null) return null;
  const d = data as Record<string, unknown>;
  const emailId = typeof d.email_id === "string" && d.email_id.length > 0 ? d.email_id : null;
  const bounce = d.bounce;
  const motivo =
    typeof bounce === "object" && bounce !== null && typeof (bounce as Record<string, unknown>).message === "string"
      ? ((bounce as Record<string, unknown>).message as string)
      : null;
  return { tipo: r.type, emailId, motivo };
}

export type AplicacaoDeEvento =
  | {
      aplicado: true;
      status: DesfechoDeEntrega["status"];
      envioId: string;
      organizationId: string;
    }
  | { aplicado: false; motivo: "ignorado" | "sem_linha" };

/**
 * Aplica UM evento à linha de entrega correspondente.
 *
 * `ignorado` = o tipo não diz nada sobre entrega (inclui abertura/clique);
 * `sem_linha` = o `email_id` não é de um envio nosso. Nenhum dos dois é
 * erro: a rota responde 200 nos dois casos. A atualização é idempotente —
 * o provedor pode reentregar o mesmo evento — e só mexe na linha do
 * `provider_message_id` (a unicidade por organização impede o evento de
 * cair na linha de outra org).
 */
export async function aplicarEventoDeEntrega(
  admin: SupabaseClient,
  evento: EventoDeEntregaRecebido,
): Promise<AplicacaoDeEvento> {
  const desfecho = desfechoDoEvento(evento.tipo, evento.motivo);
  if (!desfecho) return { aplicado: false, motivo: "ignorado" };
  if (!evento.emailId) return { aplicado: false, motivo: "sem_linha" };

  const agora = new Date().toISOString();
  const patch: Record<string, unknown> = {
    status: desfecho.status,
    updated_at: agora,
  };
  if (desfecho.status === "entregue") patch.delivered_at = agora;
  if (desfecho.status === "devolvido") {
    patch.bounced_at = agora;
    patch.motivo_falha = desfecho.motivo;
  }
  const { data, error } = await admin
    .from("prospecting_email_envios")
    .update(patch)
    .eq("provider_message_id", evento.emailId)
    .select("id, organization_id")
    .maybeSingle();
  if (error) {
    logger.warn("[email] webhook de entrega: atualização indisponível", { codigo: error.code });
    throw new Error("webhook_entrega_indisponivel");
  }
  if (!data) return { aplicado: false, motivo: "sem_linha" };
  return {
    aplicado: true,
    status: desfecho.status,
    envioId: data.id,
    organizationId: data.organization_id,
  };
}
