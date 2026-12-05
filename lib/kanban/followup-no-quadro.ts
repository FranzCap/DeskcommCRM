import type { Lead } from "@/lib/types/leads";

/** A linha de `prospecting_queue_items` como o quadro a lê — só as colunas que esta regra usa. */
export interface LinhaDoFollowUpNoQuadro {
  lead_id: string | null;
  next_send_at: string | null;
  finalidade: string | null;
}

/**
 * O follow-up pendente de um negócio — o selo do card.
 *
 * Só a data (ISO-8601 UTC) e a finalidade: o card não precisa de mais nada
 * para dizer "tem follow-up agendado para <data>".
 */
export interface FollowUpPendente {
  next_send_at: string;
  finalidade: "followup";
}

/**
 * Anexa a cada negócio do quadro o follow-up da fila B2B que está agendado
 * para ele — o selo do card ("follow-up agendado para <data>").
 *
 * PURA de propósito, como `anexarTarefasAosNegocios`: a rota do quadro faz UMA
 * leitura de `prospecting_queue_items` para o quadro inteiro e entrega as
 * linhas aqui. A regra fica testável sem banco, já que um `route.ts` do Next
 * só pode exportar os métodos HTTP.
 *
 * O selo NUNCA é estágio: o grafo `lead_state` é fixo e não tem passo de
 * follow-up, e esta função não escreve em `crm_stages` nem em nenhuma outra
 * tabela — ela só espalha um campo derivado no lead. Um negócio sem
 * follow-up pendente passa intacto (o payload do quadro não engorda).
 *
 * Com mais de um item pendente para o mesmo lead, vale o mais próximo
 * (`next_send_at` menor — a rota já ordena assim; aqui o primeiro por lead
 * vence). Item sem `next_send_at`, com outra finalidade ou sem `lead_id`
 * não é follow-up agendado e é ignorado. Item vencido (`next_send_at` no
 * passado) CONTINUA pendente — o tick ainda não o buscou (fora da janela,
 * por exemplo) e escondê-lo diria "sem follow-up" justamente quando ele
 * está atrasado.
 */
export function anexarFollowUpAosNegocios(
  leads: Lead[],
  linhas: readonly LinhaDoFollowUpNoQuadro[],
): Lead[] {
  const porNegocio = new Map<string, FollowUpPendente>();
  for (const linha of linhas) {
    if (!linha.lead_id || linha.finalidade !== "followup" || !linha.next_send_at) continue;
    const existente = porNegocio.get(linha.lead_id);
    if (existente && existente.next_send_at <= linha.next_send_at) continue;
    porNegocio.set(linha.lead_id, { next_send_at: linha.next_send_at, finalidade: "followup" });
  }
  if (porNegocio.size === 0) return leads;

  return leads.map((lead) => {
    const followup = porNegocio.get(lead.id);
    return followup ? { ...lead, followup_pendente: followup } : lead;
  });
}

/**
 * A data do selo, dia/mês no fuso da operação (America/Sao_Paulo — a mesma
 * régua do tick, que agenda o follow-up na janela de envio). ISO inválido
 * volta como veio, nunca como data inventada: o selo mostra o texto, e o
 * dado torto fica visível para quem depura em vez de virar "01/01".
 *
 * A etiqueta BCP-47 (`tag`) vem por parâmetro — quem chama lê
 * `useTagDeIdioma()` — para a data seguir quem está lendo, como o `t`:
 * fixar "pt-BR" aqui reprova o guarda de i18n (a data nasceria em
 * português para todo mundo, inclusive quem lê espanhol).
 */
export function formatarDataDoFollowUp(nextSendAt: string, tag: string): string {
  const instante = new Date(nextSendAt);
  if (Number.isNaN(instante.getTime())) return nextSendAt;
  return new Intl.DateTimeFormat(tag, {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
  }).format(instante);
}
