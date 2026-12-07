/**
 * O `enviar_email` DO TURNO — a ferramenta nativa que manda e-mail ao lead.
 *
 * ─── O que ela é ─────────────────────────────────────────────────────────────
 *
 * Quando alguém pede contato por e-mail — ou quando o WhatsApp não é o melhor
 * caminho — o agente chama esta ferramenta e o e-mail sai sozinho, sem humano
 * no meio. O destino é SEMPRE o e-mail cadastrado no card do lead desta
 * conversa: a ferramenta não recebe `to`, e o modelo nunca inventa
 * destinatário.
 *
 * ─── O que ela NÃO é ─────────────────────────────────────────────────────────
 *
 * Não é o `send_message` com outro transporte: ela não passa pela cadeia
 * before-send do WhatsApp (janela, anti-ban, teto de respostas por conversa
 * são físicas do WhatsApp), não entra no ledger de mensagens e não cria
 * linha em `messages` — o registro dela é a linha de entrega
 * (`prospecting_email_envios`, com `queue_item_id` nulo: não nasceu da fila).
 * O teto que vale aqui é o de e-mails da organização (o mesmo da fila).
 *
 * ─── Desfecho é ensino, nunca exceção ────────────────────────────────────────
 *
 * Sem e-mail no contato, bloqueio, recusa ou falha do transporte voltam como
 * erro de ENSINO (`{ ok: false, error: { code, message } }`) — o modelo lê e
 * decide o próximo passo. Exceção mataria o turno, e um e-mail que não saiu
 * não é motivo para calar o atendimento.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import {
  enviarEmailDaOrganizacao,
  remetenteDaOrganizacao,
} from "@/lib/email/envio-da-organizacao";
import {
  registrarEnvioDeEmail,
  resolverEmailDoContato,
} from "@/lib/prospecting/email-da-abordagem";
import { logger } from "@/lib/logger";

export interface EnviarEmailDoTurnoInput {
  organizationId: string;
  contactId: string;
  conversationId: string;
  assunto: string;
  corpo: string;
}

export type ResultadoEnviarEmailDoTurno =
  | { ok: true; email_id?: string; via: "resend" | "smtp" }
  | { ok: false; error: { code: string; message: string } };

function escaparHtml(texto: string): string {
  return texto
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const MENSAGEM_POR_MOTIVO: Record<string, string> = {
  sem_email: "Não há e-mail cadastrado para este lead. Avise a pessoa e peça o e-mail, ou continue pelo WhatsApp.",
  bloqueado: "Este contato está bloqueado e não recebe e-mail. Não insista.",
  recusa: "Este contato pediu para não receber e-mail. Não insista.",
  anonimizado: "Este contato foi anonimizado e não tem e-mail para receber. Não insista.",
  leitura_indisponivel: "Não deu para ler o cadastro do contato agora. Tente de novo neste turno, ou continue pelo WhatsApp.",
};

export interface EnviarEmailDoTurnoDeps {
  admin: SupabaseClient;
  /** Injetável para o teste — o padrão é o envio real pela organização. */
  enviar?: typeof enviarEmailDaOrganizacao;
}

export async function executarEnvioDeEmailDoTurno(
  deps: EnviarEmailDoTurnoDeps,
  input: EnviarEmailDoTurnoInput,
): Promise<ResultadoEnviarEmailDoTurno> {
  const enviar = deps.enviar ?? enviarEmailDaOrganizacao;
  const assunto = (input.assunto ?? "").trim();
  const corpo = (input.corpo ?? "").trim();
  if (assunto.length === 0 || corpo.length === 0) {
    return {
      ok: false,
      error: {
        code: "email_vazio",
        message: "O assunto e o corpo do e-mail não podem ficar vazios. Escreva os dois e chame enviar_email de novo.",
      },
    };
  }

  const destino = await resolverEmailDoContato(deps.admin, input.organizationId, input.contactId);
  if (!destino.ok) {
    return {
      ok: false,
      error: {
        code: `email_${destino.motivo}`,
        message: MENSAGEM_POR_MOTIVO[destino.motivo] ?? "Não deu para enviar o e-mail agora.",
      },
    };
  }

  const remetente = await remetenteDaOrganizacao(deps.admin, input.organizationId);
  const resultado = await enviar(deps.admin, input.organizationId, {
    to: destino.email,
    subject: assunto,
    html: escaparHtml(corpo).replace(/\n/g, "<br />\n"),
    text: corpo,
    ...(remetente.fromName ? { fromName: remetente.fromName } : {}),
    ...(remetente.replyTo ? { replyTo: remetente.replyTo } : {}),
    tags: [{ name: "origem", value: "agente" }],
  });

  if (!resultado.ok) {
    await registrarEnvioDeEmail(deps.admin, {
      organizationId: input.organizationId,
      queueItemId: null,
      contactId: input.contactId,
      conversationId: input.conversationId,
      status: "falhou",
      via: resultado.via,
      motivoFalha: resultado.error,
      detalheFalha: resultado.details ?? null,
    });
    logger.warn("[agente] envio de e-mail falhou no transporte", {
      organization_id: input.organizationId,
      contact_id: input.contactId,
      erro: resultado.error,
    });
    return {
      ok: false,
      error: {
        code: `email_${resultado.error}`,
        message: "O e-mail não pôde ser enviado agora. Avise a pessoa e continue pelo WhatsApp.",
      },
    };
  }

  await registrarEnvioDeEmail(deps.admin, {
    organizationId: input.organizationId,
    queueItemId: null,
    contactId: input.contactId,
    conversationId: input.conversationId,
    providerMessageId: resultado.id ?? null,
    status: "aceito",
    via: resultado.via,
  });
  return { ok: true, email_id: resultado.id, via: resultado.via };
}
