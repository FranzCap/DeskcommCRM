/**
 * O DADO DO LEAD NO TURNO DE RESPOSTA (inbound).
 *
 * No turno de resposta o modelo recebia só: instruções do agente + contexto da
 * campanha + contato (nome, telefone, e-mail, tags) + histórico. O dado do
 * lead — o card do negócio (concorrente, avaliação), o site pronto e a cidade —
 * nunca chegava: o site só existe no item da fila (que o turno de resposta não
 * lia), a cidade existe em `contacts.city` mas `getLeadContext` não a
 * selecionava, e o bloco do negócio só entrava no follow-up. Sem o dado, o
 * modelo omitia ou inventava.
 *
 * Este carregador junta as três leituras num bloco só, em paralelo, e devolve
 * string vazia quando não há nada — a mesma régua de `carregarBlocoDoNegocio`:
 * o bloco é ACRÉSCIMO e nunca derruba o turno.
 */
import type pg from 'pg';

import { carregarBlocoDoNegocio } from './negocio-do-followup';

type LogDeAviso = {
  warn: (msg: string, fields?: Record<string, unknown>) => void;
};

function textoLimpo(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t === '' ? null : t;
}

async function lerCidade(
  pool: Pick<pg.Pool, 'query'>,
  tenantId: string,
  leadId: string,
  log?: LogDeAviso,
): Promise<string | null> {
  try {
    const { rows } = await pool.query<{ city: string | null; state: string | null }>(
      `select city, state from contacts where organization_id = $1 and id = $2`,
      [tenantId, leadId],
    );
    const city = textoLimpo(rows?.[0]?.city);
    if (!city) return null;
    const state = textoLimpo(rows?.[0]?.state);
    return state ? `${city}/${state}` : city;
  } catch (err) {
    log?.warn('cidade fora do bloco do lead no turno de resposta — leitura falhou', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

async function lerSitePronto(
  pool: Pick<pg.Pool, 'query'>,
  tenantId: string,
  conversationId: string,
  log?: LogDeAviso,
): Promise<string | null> {
  try {
    const { rows } = await pool.query<{ site_url: string | null }>(
      `select site_url from public.prospecting_queue_items
        where organization_id = $1 and conversation_id = $2 and site_url is not null
        order by created_at desc limit 1`,
      [tenantId, conversationId],
    );
    return textoLimpo(rows?.[0]?.site_url);
  } catch (err) {
    log?.warn('site pronto fora do bloco do lead no turno de resposta — leitura falhou', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * O bloco que entra no prompt do turno de resposta. String vazia quando não há
 * negócio, cidade nem site — o chamador então não acrescenta nada e o turno
 * segue exatamente como antes.
 */
export async function carregarBlocoDoLeadResposta(
  pool: Pick<pg.Pool, 'query'>,
  tenantId: string,
  leadId: string,
  conversationId: string,
  log?: LogDeAviso,
): Promise<string> {
  const [blocoNegocio, cidade, site] = await Promise.all([
    carregarBlocoDoNegocio(pool, tenantId, leadId, log),
    lerCidade(pool, tenantId, leadId, log),
    lerSitePronto(pool, tenantId, conversationId, log),
  ]);
  const partes: string[] = [];
  if (blocoNegocio) partes.push(blocoNegocio);
  if (cidade) partes.push(`Cidade: ${cidade}`);
  if (site) {
    partes.push(
      `Site pronto: ${site}`,
      'É CONTEXTO, não ordem: só cite ou envie o link quando o roteiro liberar — o roteiro SDR só libera o link após o micro-sim.',
    );
  }
  if (partes.length === 0) return '';
  return [
    '## Dados deste lead (contexto real — use para personalizar, sem inventar o que não está aqui)',
    ...partes,
  ].join('\n');
}
