/**
 * Quem atende quem responde a uma ABORDAGEM DA FILA B2B.
 *
 * ═══ Por que a fila precisa do próprio degrau ═══
 *
 * A fila aborda gente que nunca falou com a empresa, e a conversa nasce da
 * abordagem — não de uma campanha clássica (`campaign_recipients` é zero
 * para as conversas da fila) nem de uma frase de anúncio
 * (`campaign_entry_agent_id` é nulo). Sem degrau próprio, a resposta cai no
 * roteador, que classifica a INTENÇÃO da resposta — não a origem: um lead
 * hunter perguntando preço classifica como SaaS e troca de agente; um lead
 * de site cai no SDR mesmo quando o classificador não casa nada (o agente
 * publicado da sessão com maior prioridade). A fila é a razão de a conversa
 * existir — o mesmo argumento que justifica o degrau da campanha — e ela
 * sabe algo que o classificador não tem como inferir: quem abordou.
 *
 * ═══ Só conversa que NASCEU da fila ═══
 *
 * A consulta exige que a conversa seja a MESMA que um item da fila criou
 * (`prospecting_queue_items.conversation_id`). O contato antigo que responde
 * a uma reativação continua com quem já o atendia; o item mais recente da
 * conversa vence (`created_at desc`), que é o da abordagem que a criou — o
 * follow-up carrega o mesmo agente, então a ordem não troca o dono.
 *
 * ═══ Leitura por turno, sem carimbo ═══
 *
 * Como a campanha de entrada depois da decisão do mantenedor (2026-11-05):
 * `select` puro, sem escrita e sem estado a gastar. O turno adiado pela
 * janela anti-ban não tira a conversa do agente, e a troca explícita de
 * agente no meio da conversa continua valendo (a passagem grava
 * `active_ai_agent_id`, e o degrau da fila só vale quando a conversa nasceu
 * da fila — quem foi passado de propósito não volta sozinho).
 *
 * O que NÃO passa por aqui:
 * - Conversa que não veio da fila: nenhum item aponta para ela;
 * - item sem `agent_id` (ingestão antiga, anterior ao rewire): `null`;
 * - agente arquivado ou sem versão publicada: `_loadAgentById` devolve
 *   `null` e o turno segue pela régua do número (falha aberta);
 * - agente de outra organização: o `_loadAgentById` filtra por
 *   `organization_id`;
 * - dono humano, silêncio, opt-out: a régua de elegibilidade barra ANTES, no
 *   drain e no início do turno — este degrau não tem como passar por cima
 *   dela, porque nem chega a rodar.
 */
import type pg from "pg";

/**
 * Teto de tempo da consulta.
 *
 * Um `await` sem limite no caminho quente do agente é defeito por si só: num dia
 * de banco lento ou de lock preso, ele seguraria o TURNO INTEIRO — a pessoa fica
 * sem resposta por causa de um enfeite de roteamento. Meio segundo é muito mais
 * que uma leitura indexada por `conversation_id` precisa, e estourar aqui só
 * significa seguir pela régua do número.
 */
const TETO_MS = 500;

/**
 * O agente declarado pelo item da fila que criou ESTA conversa, se houver.
 *
 * `null` em qualquer dúvida: item sem agente, conversa que não nasceu da
 * fila, erro de consulta, ou banco que demorou demais. Falhar aqui não pode
 * calar o atendimento — o turno segue pela régua normal (roteador, agente do
 * número, genérico).
 */
export async function agenteDaFilaDaConversa(
  db: pg.Pool,
  tenantId: string,
  conversationId: string,
): Promise<string | null> {
  return comTeto(() => db.query<{ agent_id: string | null }>(
    `select q.agent_id
       from prospecting_queue_items q
      where q.organization_id = $1
        and q.conversation_id = $2
        and q.agent_id is not null
      order by q.created_at desc
      limit 1`,
    [tenantId, conversationId],
  ));
}

/**
 * CORRE A CONSULTA COM TETO DE TEMPO, e transforma qualquer dúvida em `null`.
 *
 * `Promise.race` e não `statement_timeout`: o teto tem de valer também quando a
 * conexão nem chega a ser obtida (pool esgotado), que é exatamente o caso em que
 * o turno ficaria pendurado. Falhar aqui não pode calar o atendimento — quem
 * chama segue pela régua do número.
 */
async function comTeto<T extends { rows: Array<Record<string, unknown>> }>(
  consulta: () => Promise<T>,
): Promise<string | null> {
  try {
    const resultado = await Promise.race([
      consulta(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), TETO_MS)),
    ]);
    if (resultado === null) return null;
    const linha = resultado.rows[0] as { agent_id?: string | null } | undefined;
    return linha?.agent_id ?? null;
  } catch {
    return null;
  }
}
