/**
 * Ferramenta nativa do turno: `iniciar_abordagem_indicado`.
 *
 * Quando alguém passa o contato do responsável/decisor dentro de uma
 * conversa, o agente chama esta ferramenta UMA vez por contato passado. Ela
 * abre a abordagem com essa pessoa: cria o contato e a conversa dele,
 * registra a indicação como base legal e enfileira a primeira mensagem na
 * fila B2B — que envia na janela e no ritmo da campanha, com o texto escrito
 * pelo SDR na hora. Nada aqui manda mensagem direta: o envio é sempre o tick.
 *
 * Fail-closed: qualquer guarda que recuse devolve um motivo estruturado, e
 * nada é criado. A ordem é a do desenho (§4.2): normalização, 5 guardas,
 * contato, conversa, base legal + item, marcação da indicação.
 *
 * O lead original e a campanha vêm do item de fila mais recente da conversa
 * (ou do contato, quando a conversa não tem item); sem item, o lead vem de
 * `crm_leads` pelo contato e a campanha é a B2B rodando da org. Sem lead, a
 * ferramenta recusa — não há empresa para abordar.
 */
import type pg from "pg";

import {
  canonicalPhoneBR,
  normalizePhoneBR,
  phoneLookupVariants,
} from "@/lib/channels/phone-variants";
import { nomeDoContato } from "@/lib/contacts/rotulo-do-contato";
import { ehNumeroInternoDeAviso } from "@/lib/escalacao/numero-interno-de-aviso";
import { logger } from "@/lib/logger";
import { parseDialablePhone, phoneToWhatsappId } from "@/lib/messaging/contact-card";
import { enfileirarItemFilaB2B } from "@/lib/prospecting/fila-b2b-store";
import { consultaPelaConexao } from "@/lib/prospecting/whatsapp";
import type { createAdminClient } from "@/lib/supabase/admin";

type AdminClient = ReturnType<typeof createAdminClient>;

/** O WhatsApp do dono (o 92, número que envia a prospecção do tenant 2). */
const TELEFONE_DO_DONO = "+554192049684";

/**
 * Mesmo número, ignorando a variante com/sem nono dígito — a mesma régua do
 * `wa_identity`. Comparar o texto canônico direto erra aqui: o telefone do
 * dono é `554192049684` (12 dígitos) e o `canonicalPhoneBR` dele é
 * `+5541992049684` (13, com o 9 devolvido) — sem a variante, a guarda 3
 * nunca casaria.
 */
function mesmoTelefone(a: string, b: string): boolean {
  const variantes = new Set(phoneLookupVariants(a));
  return phoneLookupVariants(b).some((v) => variantes.has(v));
}

export interface IniciarAbordagemIndicadoInput {
  telefone: string;
  nome?: string;
  mensagem_origem_id?: string;
}

export interface IniciarAbordagemIndicadoDeps {
  pool: pg.Pool;
  admin: AdminClient;
  organizationId: string;
  /** Quem passou o cartão (o contato do turno). */
  remetenteContactId: string;
  /** A conversa do turno (onde o cartão foi passado). */
  conversationId: string;
  requestId: string;
}

export type IniciarAbordagemIndicadoResult =
  | {
      ok: true;
      queue_item_id: string;
      contato_id: string;
      conversation_id: string;
      next_send_at: string | null;
    }
  | {
      ok: false;
      reason:
        | "telefone_invalido"
        | "mesmo_numero_remetente"
        | "mesmo_numero_lead"
        | "numero_interno"
        | "ja_em_abordagem"
        | "sem_whatsapp"
        | "sem_lead_original"
        | "sem_campanha"
        | "falha_interna";
      message: string;
      queue_item_id?: string;
    };

interface OrigemResolvida {
  leadId: string;
  leadContactId: string | null;
  tenantId: number;
  campaignId: string;
  channelSessionId: string;
  siteUrl: string | null;
}

/** O item de fila mais recente da conversa (ou do contato) — lead, campanha, sessão e site do lead original. */
async function resolverOrigemPeloItem(
  pool: pg.Pool,
  organizationId: string,
  conversationId: string,
  remetenteContactId: string,
): Promise<OrigemResolvida | null> {
  const { rows } = await pool.query<{
    lead_id: string;
    contact_id: string | null;
    tenant_id: number;
    campaign_id: string | null;
    channel_session_id: string | null;
    site_url: string | null;
  }>(
    `SELECT lead_id, contact_id, tenant_id, campaign_id, channel_session_id, site_url
       FROM public.prospecting_queue_items
      WHERE organization_id = $1
        AND (conversation_id = $2 OR contact_id = $3)
      ORDER BY created_at DESC LIMIT 1`,
    [organizationId, conversationId, remetenteContactId],
  );
  const item = rows[0];
  if (!item || !item.campaign_id || !item.channel_session_id) return null;
  return {
    leadId: item.lead_id,
    leadContactId: item.contact_id,
    tenantId: item.tenant_id,
    campaignId: item.campaign_id,
    channelSessionId: item.channel_session_id,
    siteUrl: item.site_url,
  };
}

/** Sem item: o lead vem de `crm_leads` pelo contato, a campanha é a B2B rodando da org. */
async function resolverOrigemSemItem(
  pool: pg.Pool,
  organizationId: string,
  remetenteContactId: string,
): Promise<OrigemResolvida | null> {
  const [lead, campanha, fonte] = await Promise.all([
    pool.query<{ id: string; contact_id: string | null }>(
      `SELECT id, contact_id FROM public.crm_leads
        WHERE organization_id = $1 AND contact_id = $2
        ORDER BY created_at DESC LIMIT 1`,
      [organizationId, remetenteContactId],
    ),
    pool.query<{ id: string }>(
      `SELECT id FROM public.prospecting_campaigns
        WHERE organization_id = $1 AND status = 'running'
        ORDER BY created_at DESC LIMIT 1`,
      [organizationId],
    ),
    pool.query<{ fila_b2b_channel_session_id: string | null; fila_b2b_tenant_id: number | null }>(
      `SELECT fila_b2b_channel_session_id, fila_b2b_tenant_id FROM public.webhook_sources
        WHERE organization_id = $1 AND fila_b2b_channel_session_id IS NOT NULL LIMIT 1`,
      [organizationId],
    ),
  ]);
  const leadRow = lead.rows[0];
  const campanhaRow = campanha.rows[0];
  const fonteRow = fonte.rows[0];
  if (!leadRow || !campanhaRow || !fonteRow?.fila_b2b_channel_session_id) return null;
  return {
    leadId: leadRow.id,
    leadContactId: leadRow.contact_id,
    tenantId: fonteRow.fila_b2b_tenant_id ?? 2,
    campaignId: campanhaRow.id,
    channelSessionId: fonteRow.fila_b2b_channel_session_id,
    siteUrl: null,
  };
}

async function lerTelefoneDoContato(
  admin: AdminClient,
  organizationId: string,
  contactId: string | null,
): Promise<{ telefone: string | null; nome: string | null }> {
  if (!contactId) return { telefone: null, nome: null };
  const { data } = await admin
    .from("contacts")
    .select("phone_number, name, display_name")
    .eq("organization_id", organizationId)
    .eq("id", contactId)
    .maybeSingle();
  const linha = data as { phone_number?: string | null; name?: string | null; display_name?: string | null } | null;
  return {
    telefone: linha?.phone_number?.trim() || null,
    nome: nomeDoContato(linha),
  };
}

/** Item ainda ativo (pending/reserved) para o mesmo lead + campanha + contato indicado. */
async function buscarItemAtivoDoIndicado(
  pool: pg.Pool,
  organizationId: string,
  leadId: string,
  campaignId: string,
  telefone: string,
): Promise<string | null> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT q.id FROM public.prospecting_queue_items q
       JOIN public.contacts c ON c.id = q.contact_id
      WHERE q.organization_id = $1 AND q.lead_id = $2 AND q.campaign_id = $3
        AND c.phone_number = $4
        AND q.status IN ('pending', 'reserved')
      LIMIT 1`,
    [organizationId, leadId, campaignId, telefone],
  );
  return rows[0]?.id ?? null;
}

async function marcarIndicacao(
  admin: AdminClient,
  organizationId: string,
  mensagemOrigemId: string | undefined,
  patch: { status: string; motivo_recusa?: string; queue_item_id?: string },
): Promise<void> {
  if (!mensagemOrigemId) return;
  await admin
    .from("contatos_indicados")
    .update({
      status: patch.status,
      ...(patch.motivo_recusa ? { motivo_recusa: patch.motivo_recusa } : {}),
      ...(patch.queue_item_id ? { queue_item_id: patch.queue_item_id } : {}),
      acted_at: new Date().toISOString(),
    })
    .eq("organization_id", organizationId)
    .eq("mensagem_origem_id", mensagemOrigemId);
}

export async function iniciarAbordagemIndicado(
  deps: IniciarAbordagemIndicadoDeps,
  input: IniciarAbordagemIndicadoInput,
): Promise<IniciarAbordagemIndicadoResult> {
  const { pool, admin, organizationId, remetenteContactId, conversationId, requestId } = deps;
  const logBase = {
    organization_id: organizationId,
    request_id: requestId,
    conversation_id: conversationId,
  };

  // 1. Normaliza o telefone. Número brasileiro digitado na conversa vem sem
  // DDI e muitas vezes sem o nono dígito ("41 8744 8929") — a régua BR
  // devolve o 9 e o +55. Sem ela, o parse genérico lia "41" como DDI e o
  // indicado nascia num número de outro país. Inválido → erro de ensino.
  const telefoneBR = normalizePhoneBR(input.telefone);
  const discavel = telefoneBR ?? parseDialablePhone(input.telefone);
  if (!discavel) {
    return {
      ok: false,
      reason: "telefone_invalido",
      message:
        "esse telefone não parece um número válido — confirma só o dígito que faltou, sem pedir o número todo de novo.",
    };
  }
  const telefone = canonicalPhoneBR(discavel);

  // O lead original e a campanha — sem eles não há empresa para abordar.
  const origem =
    (await resolverOrigemPeloItem(pool, organizationId, conversationId, remetenteContactId)) ??
    (await resolverOrigemSemItem(pool, organizationId, remetenteContactId));
  if (!origem) {
    return {
      ok: false,
      reason: "sem_lead_original",
      message: "não encontrei a empresa desta conversa para apresentar — continua o atendimento por aqui.",
    };
  }

  const remetente = await lerTelefoneDoContato(admin, organizationId, remetenteContactId);
  const contatoDoLead = await lerTelefoneDoContato(admin, organizationId, origem.leadContactId);

  // 2. Guarda 1 — mesmo número de quem passou (a pessoa passou o próprio cartão).
  if (remetente.telefone && mesmoTelefone(remetente.telefone, telefone)) {
    return {
      ok: false,
      reason: "mesmo_numero_remetente",
      message: "esse é o seu próprio número — continua falando com você por aqui mesmo.",
    };
  }
  // 3. Guarda 2 — mesmo número do lead original (passaram o número da empresa, não o do decisor).
  if (contatoDoLead.telefone && mesmoTelefone(contatoDoLead.telefone, telefone)) {
    return {
      ok: false,
      reason: "mesmo_numero_lead",
      message: "esse é o número da empresa, então continuo falando com você por aqui mesmo.",
    };
  }
  // 4. Guarda 3 — número interno (aviso de caso da org ou o telefone do dono).
  const interno =
    mesmoTelefone(telefone, TELEFONE_DO_DONO) ||
    (await ehNumeroInternoDeAviso(admin, organizationId, { kind: "phone", phone: telefone, lid: null }));
  if (interno) {
    return {
      ok: false,
      reason: "numero_interno",
      message: "esse é um número interno nosso — não dá para abordar por ele.",
    };
  }
  // 5. Guarda 4 — já em abordagem (item ativo para o mesmo lead + campanha + contato).
  const ativoExistente = await buscarItemAtivoDoIndicado(
    pool,
    organizationId,
    origem.leadId,
    origem.campaignId,
    telefone,
  );
  if (ativoExistente) {
    return {
      ok: false,
      reason: "ja_em_abordagem",
      message: "essa pessoa já está na fila para receber nossa mensagem — não precisa passar o contato de novo.",
      queue_item_id: ativoExistente,
    };
  }
  // 6. Guarda 5 — sem WhatsApp (a mesma checagem da ingestão da fila; null = "não deu para saber", nunca recusa).
  const consultar = await consultaPelaConexao(pool, organizationId, origem.channelSessionId);
  const temConta = consultar ? await consultar(telefone) : null;
  if (temConta === false) {
    await marcarIndicacao(admin, organizationId, input.mensagem_origem_id, {
      status: "recusado",
      motivo_recusa: "sem_whatsapp",
    });
    return {
      ok: false,
      reason: "sem_whatsapp",
      message: "esse número não tem WhatsApp, então não consigo falar com ele por lá.",
    };
  }

  // 7. Cria/reencontra o contato — dedup por wa_identity (se o webhook já
  // criou, é o mesmo id).
  const nomeIndicado = input.nome?.trim() || null;
  const { data: contatoId, error: erroContato } = await admin.rpc("fn_upsert_wa_contact" as never, {
    p_org: organizationId,
    p_kind: "phone",
    p_phone: telefone,
    p_lid: null,
    p_chat_id: `${phoneToWhatsappId(telefone)}@c.us`,
    p_notify: nomeIndicado,
  } as never);
  if (erroContato || !contatoId) {
    logger.error("[contato-indicado] contato do indicado nao criado", {
      ...logBase,
      detail: erroContato?.message ?? "sem id",
    });
    return {
      ok: false,
      reason: "falha_interna",
      message: "não consegui abrir a conversa com essa pessoa agora — continua o atendimento por aqui.",
    };
  }

  // 8. Cria a conversa — a sessão é a da campanha (o 92 no tenant 2). O
  // índice único 1:1 impede conversa duplicada.
  const { data: conversaId, error: erroConversa } = await admin.rpc(
    "fn_upsert_wa_conversation" as never,
    {
      p_org: organizationId,
      p_contact: contatoId,
      p_session: origem.channelSessionId,
    } as never,
  );
  if (erroConversa || !conversaId) {
    logger.error("[contato-indicado] conversa do indicado nao criada", {
      ...logBase,
      contato_id: contatoId,
      detail: erroConversa?.message ?? "sem id",
    });
    return {
      ok: false,
      reason: "falha_interna",
      message: "não consegui abrir a conversa com essa pessoa agora — continua o atendimento por aqui.",
    };
  }

  // 9. Registra a base legal e enfileira — mesmo lead/campanha/site do
  // original; o tick envia na janela e no teto da campanha.
  const agora = new Date();
  const indicadoPorNome = remetente.nome ?? "quem passou o contato";
  const referencia = `Indicado por ${indicadoPorNome} em ${agora.toISOString()} na conversa ${conversationId} — contato passado pela própria pessoa no WhatsApp`;

  // A guarda do tick lê a base legal do CONTATO (`consent.legitimate_interest`),
  // não da linha em prospecting_legal_bases: sem carimbar aqui, todo indicado
  // morria no envio com "Sem base legal (LGPD)" (medido 14/12, Inbox Vidros).
  // Merge no nível superior, preservando o consent que já existir.
  const { data: contatoAtual } = await admin
    .from("contacts")
    .select("consent")
    .eq("organization_id", organizationId)
    .eq("id", contatoId as string)
    .maybeSingle();
  const consentAtual = ((contatoAtual as { consent?: unknown } | null)?.consent ?? {}) as Record<
    string,
    unknown
  >;
  const { error: erroConsent } = await admin
    .from("contacts")
    .update({
      consent: { ...consentAtual, legitimate_interest: { ref: referencia } },
    })
    .eq("organization_id", organizationId)
    .eq("id", contatoId as string);
  if (erroConsent) {
    logger.error("[contato-indicado] base legal nao carimbada no contato", {
      ...logBase,
      contato_id: contatoId,
      detail: erroConsent.message,
    });
    return {
      ok: false,
      reason: "falha_interna",
      message: "não consegui registrar a indicação agora — continua o atendimento por aqui.",
    };
  }
  const enfileirado = await enfileirarItemFilaB2B(pool, {
    organizationId,
    tenantId: origem.tenantId,
    leadId: origem.leadId,
    origin: "contato_indicado",
    reference: referencia,
    requestId,
    campaignId: origem.campaignId,
    channelSessionId: origem.channelSessionId,
    contactId: contatoId as string,
    conversationId: conversaId as string,
    siteUrl: origem.siteUrl,
    finalidade: "abordagem_inicial",
    indicacao: {
      indicado_por_nome: indicadoPorNome,
      // Nome do indicado NÃO é descartado (vigia 09:27): vai no item para
      // a abertura e o estado saberem quem decide.
      nome_indicado: nomeIndicado,
      indicado_por_contact_id: remetenteContactId,
      conversa_origem_id: conversationId,
      mensagem_origem_id: input.mensagem_origem_id ?? null,
    },
    idempotencyKey: `indicacao:${origem.tenantId}:${origem.leadId}:${telefone}`,
  });
  if (!enfileirado.created) {
    if (enfileirado.reason === "sem_whatsapp") {
      await marcarIndicacao(admin, organizationId, input.mensagem_origem_id, {
        status: "recusado",
        motivo_recusa: "sem_whatsapp",
      });
      return {
        ok: false,
        reason: "sem_whatsapp",
        message: "esse número não tem WhatsApp, então não consigo falar com ele por lá.",
      };
    }
    if (
      enfileirado.reason === "duplicate_lead_campaign_active" ||
      enfileirado.reason === "duplicate_idempotency_key"
    ) {
      return {
        ok: false,
        reason: "ja_em_abordagem",
        message: "essa pessoa já está na fila para receber nossa mensagem — não precisa passar o contato de novo.",
      };
    }
    logger.error("[contato-indicado] item do indicado nao enfileirado", {
      ...logBase,
      contato_id: contatoId,
      reason: enfileirado.reason ?? null,
    });
    return {
      ok: false,
      reason: "falha_interna",
      message: "não consegui colocar essa pessoa na fila agora — continua o atendimento por aqui.",
    };
  }

  // 10. Marca a indicação como em andamento, com o item da fila.
  await marcarIndicacao(admin, organizationId, input.mensagem_origem_id, {
    status: "em_andamento",
    queue_item_id: enfileirado.queueItemId ?? undefined,
  });

  return {
    ok: true,
    queue_item_id: enfileirado.queueItemId as string,
    contato_id: contatoId as string,
    conversation_id: conversaId as string,
    // O item nasce sem next_send_at: o tick pega na próxima janela.
    next_send_at: null,
  };
}
