/**
 * O handoff parado deixa de ser invisível.
 *
 * ## O defeito, medido em produção (VPS, 2026-11-30)
 *
 * Jocélio Garcia pediu para remarcar a call e ficou esperando desde 30/nov
 * 16:41. A passagem para humano gravou `bot_silenced_until = 'infinity'`, as
 * mensagens novas não criavam turno de IA, ficavam na fila humana — e ninguém
 * olhava a caixa, ninguém respondia, nenhum alerta disparava. O cliente ficou
 * mudo por dias sem que o sistema dissesse nada a ninguém.
 *
 * A devolução automática (`lib/escalacao/devolucao-automatica.ts`) resolve a
 * metade do cliente: passado o prazo sem sinal humano, o bot volta sozinho.
 * Mas o DONO precisa saber que isso aconteceu — que uma conversa ficou parada
 * o prazo inteiro sem ninguém da equipe responder. É o que este arquivo faz:
 * quando a devolução automática acontece (no cron ou no turno), abre UM aviso
 * na Central para a conversa, dizendo há quanto tempo ela estava parada e que
 * a IA voltou sozinha.
 *
 * ## Por que o aviso é por CONVERSA, e não por canal
 *
 * O silêncio da janela anti-ban (`aviso-de-janela.ts`) é do número inteiro,
 * então um aviso por canal basta. O handoff parado é de UMA conversa: 50
 * conversas paradas são 50 fatos, cada um com seu cliente e seu tempo. O dedup
 * é por conversa (`ref_id = conversation_id` + `status = 'open'`): a mesma
 * conversa parada duas vezes não vira dois avisos, e a segunda devolução
 * automática dela — depois de um humano assumir e parar de novo — abre um
 * aviso novo, porque o anterior já foi resolvido na assunção.
 *
 * ## Por que ele se resolve sozinho
 *
 * Um aviso que só o humano fecha viraria dívida: a equipe assume a conversa e
 * o painel continuaria dizendo que ela está parada. `resolverAvisoDeHandoffParado`
 * é chamado em `performHumanHandoff` — o ponto em que uma pessoa assume a
 * conversa de novo. O laço fecha onde ele foi aberto.
 *
 * `kind='other'` de propósito: um kind próprio exigiria migration + apêndice no
 * baseline, e o CHECK de `agent_inbox_items.kind` quebraria o `update.sh` de
 * todo clone que ainda não a aplicou. Quem distingue este aviso dos outros é o
 * `ref_kind`, que é texto livre. Mesmo padrão de `aviso-de-janela.ts`.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";
import type { Queryable } from "@/lib/agent-engine/queue/queue";

/** O `ref_kind` que identifica este aviso — a chave de dedup e de resolução. */
export const REF_KIND_HANDOFF_PARADO = "handoff_parado";

export interface AvisoDeHandoffParadoInput {
  organizationId: string;
  conversationId: string;
  /** Minutos sem sinal humano quando a devolução aconteceu. */
  minutosParado: number;
  /** O prazo que venceu (o da organização ou o próprio do número). */
  prazoMinutos: number;
}

/**
 * "há 26 horas", "há 3 dias", "há 45 minutos" — a duração que o dono lê no
 * aviso. Pura de propósito: o corpo do aviso é PERSISTIDO, e a conta tem de
 * ser a mesma em todo lugar que a escreve.
 */
export function duracaoParada(minutos: number): string {
  const m = Math.max(0, Math.floor(minutos));
  if (m >= 24 * 60) {
    const dias = Math.floor(m / (24 * 60));
    return dias === 1 ? "1 dia" : `${dias} dias`;
  }
  if (m >= 60) {
    const horas = Math.floor(m / 60);
    return horas === 1 ? "1 hora" : `${horas} horas`;
  }
  return m === 1 ? "1 minuto" : `${m} minutos`;
}

export function tituloDoAvisoDeHandoffParado(): string {
  return "O atendimento humano ficou parado e a IA voltou sozinha";
}

export function corpoDoAvisoDeHandoffParado(input: {
  minutosParado: number;
  prazoMinutos: number;
}): string {
  return (
    `Ninguém da equipe respondeu nesta conversa há ${duracaoParada(input.minutosParado)} ` +
    `(prazo: ${duracaoParada(input.prazoMinutos)}). O agente de IA voltou a responder sozinho ` +
    `para o cliente não ficar sem resposta. Se alguém da equipe quiser assumir de novo, ` +
    `basta clicar em Assumir na conversa.`
  );
}

/**
 * Abre (se ainda não houver um aberto) o aviso do handoff parado na Central.
 *
 * Devolve quantos itens criou (0 = já havia um aberto para esta conversa).
 * Nunca lança: o aviso é acessório — sem ele a devolução continua valendo, e
 * derrubar o cron ou o turno do lead por causa dele seria trocar um handoff
 * parado invisível por uma pane. A falha sai no log, com a conversa, para não
 * sumir. Mesmo contrato de `abreAvisoDeDestinoRecusado`.
 */
export async function avisarHandoffParado(
  admin: SupabaseClient,
  input: AvisoDeHandoffParadoInput,
): Promise<number> {
  try {
    const { data: jaAberto, error: erroDaBusca } = await admin
      .from("agent_inbox_items")
      .select("id")
      .eq("organization_id", input.organizationId)
      .eq("kind", "other")
      .eq("ref_kind", REF_KIND_HANDOFF_PARADO)
      .eq("ref_id", input.conversationId)
      .eq("status", "open")
      .limit(1)
      .maybeSingle();
    if (erroDaBusca) throw new Error(`busca de aviso aberto: ${erroDaBusca.message}`);
    if (jaAberto) return 0;

    const { error: erroDoInsert } = await admin.from("agent_inbox_items").insert({
      organization_id: input.organizationId,
      kind: "other",
      severity: "warn",
      title: tituloDoAvisoDeHandoffParado(),
      body: corpoDoAvisoDeHandoffParado(input),
      ref_kind: REF_KIND_HANDOFF_PARADO,
      ref_id: input.conversationId,
    });
    if (erroDoInsert) throw new Error(`aviso não entrou na Central: ${erroDoInsert.message}`);
    return 1;
  } catch (err) {
    logger.warn("[handoff-parado] não abri o aviso na Central", {
      organizationId: input.organizationId,
      conversationId: input.conversationId,
      error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
    });
    return 0;
  }
}

/**
 * Fecha o aviso quando uma pessoa assume a conversa de novo. Chamado em
 * `performHumanHandoff` — é onde se sabe, sem adivinhar, que o handoff voltou
 * a ter gente.
 *
 * Devolve quantos avisos resolveu (0 no caso normal, que é não haver nenhum).
 */
export async function resolverAvisoDeHandoffParado(
  db: Queryable,
  input: { tenantId: string; conversationId: string },
): Promise<number> {
  const { rowCount } = await db.query(
    `update agent_inbox_items
        set status = 'resolved', resolved_at = now()
      where organization_id = $1 and ref_kind = $2 and ref_id = $3 and status = 'open'`,
    [input.tenantId, REF_KIND_HANDOFF_PARADO, input.conversationId],
  );
  return rowCount ?? 0;
}
