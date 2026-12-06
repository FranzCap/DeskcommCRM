/**
 * Cartão de contato passado na conversa — a parte (a) do desenho
 * "contato passado vira abordagem ao decisor".
 *
 * Quando alguém compartilha um contato no WhatsApp, a linha `type='contact'`
 * já existe em `public.messages` (o vCard cru é o `body`). O que faltava era
 * ler o vCard: criar/reencontrar o contato do telefone passado e registrar
 * de onde ele veio — para o agente, no turno, decidir abordar (§4.2).
 *
 * Fail-open de propósito: se o parse ou o salvamento falhar, loga com
 * `request_id` + `message_id` e segue — a mensagem já está gravada, e
 * devolver erro ao provider faria o WAHA reenviar. A função NUNCA lança.
 */
import { canonicalPhoneBR } from "@/lib/channels/phone-variants";
import { logger } from "@/lib/logger";
import {
  parseDialablePhone,
  parseVcard,
  phoneToWhatsappId,
} from "@/lib/messaging/contact-card";
import type { Admin } from "./ingest";

export interface SalvarContatoCompartilhadoInput {
  organizationId: string;
  /** Quem passou o cartão (o contato do turno/remetente). */
  indicadoPorContactId: string;
  conversaOrigemId: string;
  mensagemOrigemId: string;
  /** Corpo da linha type='contact' (o vCard cru). */
  body: string | null;
  requestId: string;
}

export interface ContatoCompartilhadoSalvo {
  contatoId: string;
  indicacaoId: string;
  telefone: string;
  nome: string | null;
}

/**
 * Salva o contato passado num cartão: parse do vCard, contato por
 * `wa_identity` (sem duplicar), procedência em `source_metadata` e linha em
 * `public.contatos_indicados`. Sem telefone válido, nenhum contato é criado —
 * só o log `contato_sem_telefone` — e o agente pede o número na conversa.
 */
export async function salvarContatoCompartilhado(
  admin: Admin,
  input: SalvarContatoCompartilhadoInput,
): Promise<ContatoCompartilhadoSalvo | null> {
  const logBase = {
    organization_id: input.organizationId,
    request_id: input.requestId,
    message_id: input.mensagemOrigemId,
  };
  try {
    const cartao = parseVcard(input.body);
    const telefoneCru = cartao?.phone_number?.trim() || null;
    if (!telefoneCru) {
      logger.warn("[contato-compartilhado] cartao sem telefone; nenhum contato criado", {
        ...logBase,
        motivo: "contato_sem_telefone",
      });
      return null;
    }
    const discavel = parseDialablePhone(telefoneCru);
    if (!discavel) {
      logger.warn("[contato-compartilhado] telefone do cartao nao normaliza; nenhum contato criado", {
        ...logBase,
        motivo: "contato_telefone_invalido",
      });
      return null;
    }
    const telefone = canonicalPhoneBR(discavel);
    const nome = cartao?.name?.trim() || null;

    // Criar/reencontrar o contato — dedup por wa_identity, sem duplicar. Se
    // o contato já existia, só display_name (quando vazio) e updated_at mudam.
    const { data: contatoId, error: erroUpsert } = await admin.rpc("fn_upsert_wa_contact" as never, {
      p_org: input.organizationId,
      p_kind: "phone",
      p_phone: telefone,
      p_lid: null,
      p_chat_id: `${phoneToWhatsappId(telefone)}@c.us`,
      p_notify: nome,
    } as never);
    if (erroUpsert || !contatoId) {
      throw new Error(
        erroUpsert?.message ?? "fn_upsert_wa_contact nao devolveu contato",
      );
    }

    // Procedência no contato — merge no nível superior com COALESCE (nunca
    // `jsonb_set` aninhado: ele não cria chaves intermediárias ausentes e
    // falha em silêncio). Via admin client não há SQL cru: lê, mescla e
    // grava; o conteúdo é idempotente (a mesma mensagem gera o mesmo valor),
    // então uma corrida só reescreve o mesmo objeto.
    try {
      const { data: contatoAtual } = await admin
        .from("contacts")
        .select("source_metadata")
        .eq("organization_id", input.organizationId)
        .eq("id", contatoId as string)
        .maybeSingle();
      const atual = (contatoAtual?.source_metadata ?? {}) as Record<string, unknown>;
      await admin
        .from("contacts")
        .update({
          source_metadata: {
            ...atual,
            indicado_por: {
              contact_id: input.indicadoPorContactId,
              conversation_id: input.conversaOrigemId,
              message_id: input.mensagemOrigemId,
              indicado_em: new Date().toISOString(),
            },
          },
        })
        .eq("organization_id", input.organizationId)
        .eq("id", contatoId as string);
    } catch (err) {
      logger.warn("[contato-compartilhado] procedencia nao gravada no contato; indicacao segue", {
        ...logBase,
        contato_id: contatoId,
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    // Linha de indicação — a trilha de auditoria e o ponto de dedup. A
    // unicidade é por mensagem de origem: a reentrega do mesmo evento de
    // webhook não cria segunda linha (23505 → devolve a existente).
    const { data: indicacao, error: erroIndicacao } = await admin
      .from("contatos_indicados")
      .insert({
        organization_id: input.organizationId,
        contato_id: contatoId,
        indicado_por_contato_id: input.indicadoPorContactId,
        conversa_origem_id: input.conversaOrigemId,
        mensagem_origem_id: input.mensagemOrigemId,
        telefone_passado: telefone,
        nome_passado: nome,
        status: "pendente",
      })
      .select("id")
      .single();
    if (erroIndicacao) {
      if ((erroIndicacao as { code?: string }).code === "23505") {
        const { data: existente } = await admin
          .from("contatos_indicados")
          .select("id")
          .eq("organization_id", input.organizationId)
          .eq("mensagem_origem_id", input.mensagemOrigemId)
          .maybeSingle();
        if (existente) {
          return {
            contatoId: contatoId as string,
            indicacaoId: (existente as { id: string }).id,
            telefone,
            nome,
          };
        }
      }
      throw new Error(erroIndicacao.message);
    }
    return {
      contatoId: contatoId as string,
      indicacaoId: (indicacao as { id: string }).id,
      telefone,
      nome,
    };
  } catch (err) {
    logger.error("[contato-compartilhado] cartao nao salvo; ingestao segue", {
      ...logBase,
      detail: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
