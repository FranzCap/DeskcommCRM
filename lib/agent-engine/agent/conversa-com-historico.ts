import type pg from 'pg';

import type { LeadContextMessage } from '../edge/crm/get-lead-context';

/**
 * PRIMEIRO CONTATO vs CONVERSA COM HISTÓRICO — o divisor do freio anti-ban (#82).
 *
 * Regra do dono (09/dez 14:24, refinada 10/dez 15:35): o intervalo/throttle de
 * 12–14 min vale SÓ para a primeira mensagem (primeiro contato, abordagem nova).
 * Depois que o cliente já está conversando — tem histórico, já respondeu — NÃO
 * pode ter pausa, trava ou teto: é responder a qualquer momento e rápido, sem
 * intervalo, como um humano.
 *
 * "Tem histórico" = já existe inbound do lead na conversa. Duas leituras da
 * mesma pergunta, para os dois lugares que precisam dela:
 *
 * - `conversaTemHistorico`: sobre as mensagens que o turno JÁ carregou (sem
 *   I/O novo). É a que o turno de entrada usa: o contexto traz a conversa
 *   inteira, e o inbound que acordou o turno está nela.
 * - `conversaTemHistoricoNoBanco`: sobre `conversations.last_inbound_at`, para
 *   quem envia sem contexto carregado (o follow-up determinístico). É a MESMA
 *   leitura que `readLastInboundAt` faz na cadeia (`before-send.ts`).
 *
 * As duas falham FECHADO: sem inbound visível, o envio segue como disparo e o
 * freio fica — o comportamento antigo. Uma janela de histórico cortada (a
 * compaction troca o transcript por uma cauda recente) só esconde inbound
 * ANTIGO; o que acordou o turno é recente e está na janela.
 */

/** Alguma mensagem da conversa veio DO lead (qualquer uma — texto, áudio, foto)? */
export function conversaTemHistorico(
  mensagens: readonly LeadContextMessage[] | undefined | null,
): boolean {
  if (mensagens === undefined || mensagens === null) return false;
  for (const m of mensagens) {
    if (m === undefined) continue;
    if (m.direction === 'inbound') return true;
  }
  return false;
}

/**
 * O lead já escreveu alguma vez nesta conversa? Lê `conversations.last_inbound_at`
 * (carimbo da última inbound do contato neste número). `false` quando não há
 * conversa, quando nunca houve inbound — e quando a leitura falha, quem chama
 * decide (o follow-up trata como sem histórico e mantém o freio).
 */
export async function conversaTemHistoricoNoBanco(
  pool: pg.Pool,
  ids: { tenantId: string; leadId: string; channelSessionId: string },
): Promise<boolean> {
  const { rows } = await pool.query<{ last_inbound_at: Date | null }>(
    `select last_inbound_at from conversations
      where organization_id = $1 and contact_id = $2 and channel_session_id = $3
      order by last_inbound_at desc nulls last
      limit 1`,
    [ids.tenantId, ids.leadId, ids.channelSessionId],
  );
  return rows[0]?.last_inbound_at != null;
}
