/**
 * O E-MAIL DA ABORDAGEM DA FILA B2B — o mesmo item, o mesmo texto, o segundo canal.
 *
 * ─── Onde entra ──────────────────────────────────────────────────────────────
 *
 * `processarItemFilaB2BNoTick` chama `enviarEmailDaAbordagem` logo depois de
 * o WhatsApp aceitar o envio (`registrarEnvioAceitoFilaB2B`), com o MESMO
 * texto que saiu no WhatsApp (`abordagem.texto`, já validado por
 * `validarTextoDaAbordagem` — sem link, sem aspas de embrulho). O WhatsApp
 * continua decidindo o destino do item; o e-mail nunca muda o status dele,
 * nunca pausa a campanha e nunca derruba o tick: qualquer falha aqui só
 * registra e segue.
 *
 * ─── O que NÃO é enviado ─────────────────────────────────────────────────────
 *
 * Sem e-mail no contato → nada (o caso comum; a ausência da linha de entrega
 * é o registro). Contato bloqueado, recusa registrada no consentimento ou
 * contato anonimizado → nada. Endereço sem cara de endereço → nada. Teto de
 * 200 e-mails/hora por organização estourado → nada neste item (o WhatsApp
 * já saiu; o e-mail fica para a próxima abordagem).
 *
 * ─── O que é registrado ──────────────────────────────────────────────────────
 *
 * A linha em `prospecting_email_envios` (o aceite: `provider_message_id` +
 * `via` + `status: 'aceito'`; a falha: `status: 'falhou'` + motivo) e o
 * evento `email_enviado`/`email_falhou` na trilha do item. O bounce chega
 * depois, pelo webhook (`lib/email/webhook-de-entrega.ts`), e atualiza a
 * mesma linha — nunca cria outra.
 */
import type pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";

import { checkRateLimit } from "@/lib/ai/dispatcher/rate-limit";
import {
  enviarEmailDaOrganizacao,
  remetenteDaOrganizacao,
} from "@/lib/email/envio-da-organizacao";
import { recusaRegistrada } from "@/lib/lgpd/recusa-registrada";
import { logger } from "@/lib/logger";

/**
 * Teto de e-mails da fila por organização, por janela — o MESMO da ação
 * `send_email` de automação. O remetente é o da instalação (compartilhado
 * entre empresas quando não há conta da org), então uma fila desgovernada
 * queimaria a reputação de envio de todas.
 */
export const LIMITE_DE_EMAILS_DA_FILA_POR_JANELA = 200;
export const JANELA_DO_LIMITE_SEG = 3600;

/** Teto do assunto: primeira frase do texto, sem estourar a linha do cliente de e-mail. */
export const TETO_DO_ASSUNTO = 78;

/** Endereço com cara de endereço. NÃO é validação de entregabilidade — é o piso. */
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function emailValido(valor: unknown): string | null {
  if (typeof valor !== "string") return null;
  const limpo = valor.trim();
  return EMAIL.test(limpo) ? limpo : null;
}

/**
 * O assunto é a PRIMEIRA FRASE do texto da abordagem — as palavras do
 * agente, não um assunto inventado. Sem frase (texto de uma linha só),
 * os primeiros caracteres até o teto.
 */
export function assuntoDaAbordagem(texto: string): string {
  const limpo = texto.trim().replace(/\s+/g, " ");
  if (limpo.length === 0) return "";
  const fim = limpo.search(/[.!?\n]/);
  const primeira = fim === -1 ? limpo : limpo.slice(0, fim + 1);
  const assunto = (primeira.length > 0 ? primeira : limpo).trim();
  return assunto.length <= TETO_DO_ASSUNTO ? assunto : `${assunto.slice(0, TETO_DO_ASSUNTO - 1).trim()}…`;
}

function escaparHtml(texto: string): string {
  return texto
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** O corpo em HTML: o texto do agente, escapado, com as quebras de linha. Sem cabeçalho nem rodapé inventados. */
export function corpoHtmlDaAbordagem(texto: string): string {
  return escaparHtml(texto.trim()).replace(/\n/g, "<br />\n");
}

/** O corpo em texto puro: o texto do agente como saiu. */
export function corpoTextoDaAbordagem(texto: string): string {
  return texto.trim();
}

export type EmailDoContatoResolvido =
  | { ok: true; email: string }
  | { ok: false; motivo: "sem_email" | "bloqueado" | "recusa" | "anonimizado" | "leitura_indisponivel" };

/**
 * O e-mail do contato do item, com as recusas na frente.
 *
 * A ordem importa: bloqueio e recusa vêm ANTES do endereço, porque dizer
 * "sem e-mail" para um contato que pediu para não receber ensinaria quem lê
 * a caçar um cadastro que não é o problema. A mesma régua da ação de
 * automação (`send-email.ts`).
 */
export async function resolverEmailDoContato(
  admin: SupabaseClient,
  organizationId: string,
  contactId: string,
): Promise<EmailDoContatoResolvido> {
  const { data, error } = await admin
    .from("contacts")
    .select("email, is_blocked, consent, is_anonymized")
    .eq("organization_id", organizationId)
    .eq("id", contactId)
    .maybeSingle();
  if (error || !data) return { ok: false, motivo: "leitura_indisponivel" };
  const contato = data as {
    email?: string | null;
    is_blocked?: boolean | null;
    consent?: unknown;
    is_anonymized?: boolean | null;
  };
  if (contato.is_anonymized) return { ok: false, motivo: "anonimizado" };
  if (contato.is_blocked) return { ok: false, motivo: "bloqueado" };
  if (recusaRegistrada(contato.consent)) return { ok: false, motivo: "recusa" };
  const email = emailValido(contato.email);
  return email ? { ok: true, email } : { ok: false, motivo: "sem_email" };
}

export interface RegistrarEnvioDeEmailInput {
  organizationId: string;
  queueItemId?: string | null;
  contactId: string;
  conversationId: string;
  providerMessageId?: string | null;
  status: "aceito" | "falhou";
  via: "resend" | "smtp";
  motivoFalha?: string | null;
  detalheFalha?: string | null;
}

/**
 * Grava a linha de entrega — a prova do aceite (ou da falha).
 *
 * Falha de gravação NÃO lança: o e-mail já saiu (ou já falhou no transporte)
 * e perder o registro não pode virar um segundo defeito — quem chama registra
 * no log e segue. Devolve `false` quando não gravou.
 */
export async function registrarEnvioDeEmail(
  admin: SupabaseClient,
  input: RegistrarEnvioDeEmailInput,
): Promise<boolean> {
  try {
    const { error } = await admin.from("prospecting_email_envios").insert({
      organization_id: input.organizationId,
      queue_item_id: input.queueItemId ?? null,
      contact_id: input.contactId,
      conversation_id: input.conversationId,
      provider_message_id: input.providerMessageId ?? null,
      status: input.status,
      via: input.via,
      motivo_falha: input.motivoFalha ?? null,
      detalhe_falha: input.detalheFalha ?? null,
    });
    if (error) {
      logger.warn("[fila-b2b] entrega de e-mail não registrada", {
        organization_id: input.organizationId,
        queue_item_id: input.queueItemId ?? null,
        codigo: error.code,
      });
      return false;
    }
    return true;
  } catch {
    logger.warn("[fila-b2b] entrega de e-mail não registrada", {
      organization_id: input.organizationId,
      queue_item_id: input.queueItemId ?? null,
    });
    return false;
  }
}

export type ResultadoEmailDaAbordagem =
  | { status: "enviado"; emailId?: string; via: "resend" | "smtp" }
  | { status: "sem_email" | "recusado" | "teto" | "falhou"; motivo: string };

export interface EnviarEmailDaAbordagemInput {
  organizationId: string;
  queueItemId: string;
  contactId: string;
  conversationId: string;
  finalidade: string;
  texto: string;
  requestId: string;
}

export interface EnviarEmailDaAbordagemDeps {
  admin: SupabaseClient;
  pool: pg.Pool;
  /** Injetável para o teste — o padrão é o envio real pela organização. */
  enviar?: typeof enviarEmailDaOrganizacao;
}

/**
 * O passo de e-mail da abordagem: resolve o endereço, respeita o teto,
 * envia pelo transporte da organização e registra aceite ou falha.
 *
 * Nunca lança: o chamador é o tick da fila, e o WhatsApp já foi aceito —
 * um erro aqui não pode desfazer o envio nem falhar o item. Cada saída
 * diz o que aconteceu, para o log e o teste; o registro no banco é
 * best-effort dentro do passo.
 */
export async function enviarEmailDaAbordagem(
  deps: EnviarEmailDaAbordagemDeps,
  input: EnviarEmailDaAbordagemInput,
): Promise<ResultadoEmailDaAbordagem> {
  const enviar = deps.enviar ?? enviarEmailDaOrganizacao;
  const texto = (input.texto ?? "").trim();
  if (texto.length === 0) return { status: "falhou", motivo: "texto_vazio" };

  const destino = await resolverEmailDoContato(deps.admin, input.organizationId, input.contactId);
  if (!destino.ok) {
    if (destino.motivo === "sem_email") return { status: "sem_email", motivo: "sem_email" };
    return { status: "recusado", motivo: destino.motivo };
  }

  const teto = await checkRateLimit(
    `fila-b2b-email:${input.organizationId}`,
    LIMITE_DE_EMAILS_DA_FILA_POR_JANELA,
    JANELA_DO_LIMITE_SEG,
  );
  if (!teto.allowed) return { status: "teto", motivo: "email_limite_atingido" };

  const remetente = await remetenteDaOrganizacao(deps.admin, input.organizationId);
  const resultado = await enviar(deps.admin, input.organizationId, {
    to: destino.email,
    subject: assuntoDaAbordagem(texto),
    html: corpoHtmlDaAbordagem(texto),
    text: corpoTextoDaAbordagem(texto),
    ...(remetente.fromName ? { fromName: remetente.fromName } : {}),
    ...(remetente.replyTo ? { replyTo: remetente.replyTo } : {}),
    tags: [
      { name: "origem", value: "fila_b2b" },
      { name: "finalidade", value: input.finalidade },
    ],
  });

  if (!resultado.ok) {
    await registrarEnvioDeEmail(deps.admin, {
      organizationId: input.organizationId,
      queueItemId: input.queueItemId,
      contactId: input.contactId,
      conversationId: input.conversationId,
      status: "falhou",
      via: resultado.via,
      motivoFalha: resultado.error,
      detalheFalha: resultado.details ?? null,
    });
    await registrarEventoDeEmailNaFila(deps.pool, input, "email_falhou", {
      via: resultado.via,
      erro: resultado.error,
    });
    return { status: "falhou", motivo: resultado.error };
  }

  await registrarEnvioDeEmail(deps.admin, {
    organizationId: input.organizationId,
    queueItemId: input.queueItemId,
    contactId: input.contactId,
    conversationId: input.conversationId,
    providerMessageId: resultado.id ?? null,
    status: "aceito",
    via: resultado.via,
  });
  await registrarEventoDeEmailNaFila(deps.pool, input, "email_enviado", {
    via: resultado.via,
    email_id: resultado.id ?? null,
  });
  return { status: "enviado", emailId: resultado.id, via: resultado.via };
}

/** O evento na trilha do item — best-effort, como o rastro da ponte. */
async function registrarEventoDeEmailNaFila(
  pool: pg.Pool,
  input: EnviarEmailDaAbordagemInput,
  eventType: "email_enviado" | "email_falhou",
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO public.prospecting_queue_events (organization_id, queue_item_id, event_type, request_id, payload)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [input.organizationId, input.queueItemId, eventType, input.requestId, JSON.stringify(payload)],
    );
  } catch {
    // O rastro não pode derrubar o envio — o log do envio já registrou.
  }
}
