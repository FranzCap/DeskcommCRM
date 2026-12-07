/**
 * O ENVIO DE E-MAIL DA ORGANIZAÇÃO — a escolha de transporte num lugar só.
 *
 * ─── Por que existe ──────────────────────────────────────────────────────────
 *
 * A escolha "conta Resend da organização, senão roteador da plataforma" já
 * existia inline na ação `send_email` de automação
 * (`lib/automation/actions/send-email.ts`). A abordagem da fila e a
 * ferramenta do agente precisam da MESMA escolha — e copiar o `if` para
 * cada chamador é o defeito que o roteador existe para matar (duas réguas
 * divergiriam no dia em que a conta da org mudasse de precedência). Quem
 * escolhe é este módulo; os chamadores só montam o pedido.
 *
 * ─── A precedência ───────────────────────────────────────────────────────────
 *
 *   1. conta Resend da organização conectada → sai por ela (o domínio no
 *      `From:` é o da organização, `via: "resend"`);
 *   2. sem conta → o roteador da plataforma (`lib/email/roteador.ts`:
 *      SMTP configurado → SMTP; sem SMTP → Resend), `via` do roteador.
 *
 * Erro de leitura ou cifra inválida da conta RECUSA o envio com
 * `conta_de_email_indisponivel` — nunca troca o remetente em silêncio para
 * o da plataforma (a mesma regra da ação de automação).
 *
 * ─── O remetente ─────────────────────────────────────────────────────────────
 *
 * `remetenteDaOrganizacao` lê `organizations.settings` e devolve o nome de
 * exibição e o "responder para" que a organização configurou, quando
 * configurou (o mesmo leitor da ação de automação). Sem configuração, ou
 * com a leitura falhando, devolve o vazio: o envio sai com o remetente da
 * plataforma, como sempre saiu.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import {
  carregarContaResend,
  enviarPelaContaDaOrganizacao,
} from "@/lib/email/resend-da-organizacao";
import {
  remetenteDaOrganizacaoDeSettings,
  SEM_REMETENTE_DA_ORGANIZACAO,
  type RemetenteDaOrganizacao,
} from "@/lib/email/remetente-da-organizacao";
import { sendEmail, type EmailDeliveryError } from "@/lib/email/roteador";
import { logger } from "@/lib/logger";

export interface PedidoDeEmailDaOrganizacao {
  to: string;
  subject: string;
  html: string;
  text?: string;
  replyTo?: string;
  fromName?: string;
  tags?: { name: string; value: string }[];
}

/** O erro que o chamador registra — o mesmo vocabulário do roteador. */
export type ErroEnvioDaOrganizacao = EmailDeliveryError | "conta_de_email_indisponivel";

export type ResultadoEnvioDaOrganizacao =
  | { ok: true; id?: string; via: "resend" | "smtp" }
  | { ok: false; error: ErroEnvioDaOrganizacao; details?: string; via: "resend" | "smtp" };

/**
 * Envia UM e-mail em nome da organização, pela conta dela quando conectada.
 *
 * O `fromName`/`replyTo` do pedido vêm de `remetenteDaOrganizacao` (o
 * chamador lê); o ENDEREÇO do `From:` é o da conta da org quando há conta,
 * e o da plataforma quando não há — nunca do pedido.
 */
export async function enviarEmailDaOrganizacao(
  admin: SupabaseClient,
  organizationId: string,
  pedido: PedidoDeEmailDaOrganizacao,
): Promise<ResultadoEnvioDaOrganizacao> {
  let conta;
  try {
    conta = await carregarContaResend(admin, organizationId);
  } catch {
    return { ok: false, error: "conta_de_email_indisponivel", via: "resend" };
  }
  if (conta) {
    const resultado = await enviarPelaContaDaOrganizacao(conta, pedido);
    if (!resultado.ok) {
      return {
        ok: false,
        error: resultado.error ?? "send_failed",
        details: resultado.details,
        via: "resend",
      };
    }
    return { ok: true, id: resultado.id, via: "resend" };
  }
  const resultado = await sendEmail(pedido);
  if (!resultado.ok) {
    return {
      ok: false,
      error: resultado.error ?? "send_failed",
      details: resultado.details,
      via: resultado.via ?? "resend",
    };
  }
  return { ok: true, id: resultado.id, via: resultado.via ?? "resend" };
}

/** Códigos de erro de leitura já registrados neste processo — sem isto, um banco fora do ar enche o log. */
const avisosDeRemetenteRegistrados = new Set<string>();

/**
 * O nome de exibição e o "responder para" da organização, ou o vazio.
 *
 * Leitura que falha degrada para "sem configuração" — o envio sai como
 * sempre saiu, e o motivo fica no log. A mesma disciplina de
 * `lib/branding/saida.ts`: a leitura da marca degrada em vez de trocar um
 * problema de estética por um e-mail que não sai.
 */
export async function remetenteDaOrganizacao(
  admin: SupabaseClient,
  organizationId: string,
): Promise<RemetenteDaOrganizacao> {
  const { data, error } = await admin
    .from("organizations")
    .select("settings")
    .eq("id", organizationId)
    .maybeSingle();
  if (error) {
    if (!avisosDeRemetenteRegistrados.has(error.code ?? "?")) {
      avisosDeRemetenteRegistrados.add(error.code ?? "?");
      logger.warn("remetente da organização: não deu para ler; vale o remetente da plataforma", {
        codigo: error.code,
        detalhe: error.message,
      });
    }
    return SEM_REMETENTE_DA_ORGANIZACAO;
  }
  return remetenteDaOrganizacaoDeSettings(
    (data as { settings?: unknown } | null)?.settings ?? null,
  );
}
