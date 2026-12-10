/**
 * O AGENTE PELA ORIGEM DO LEAD (item #31, dez/2026).
 *
 * ═══ Por que a origem precisa do próprio degrau ═══
 *
 * O degrau 0c (`agente-da-fila.ts`) só vale para a conversa que NASCEU de um
 * item da fila (`prospecting_queue_items.conversation_id`). O lead que
 * ESCREVEU PRIMEIRO — a abordagem ainda não saiu, o item foi cancelado, ou
 * o lead nem tem item de fila — cai no roteador, que classifica a INTENÇÃO
 * da mensagem, não a origem: um lead hunter perguntando preço classifica
 * como SaaS e troca de agente no meio da conversa; um lead de site cai no
 * SDR pelo desempate do agente publicado da sessão. A origem do lead é a
 * razão de a conversa existir no funil de prospecção — o mesmo argumento
 * que justifica os degraus de campanha e da fila — e o classificador não
 * tem como inferi-la.
 *
 * ═══ De onde sai a origem ═══
 *
 * 1. O item da fila mais recente do CONTATO (`contact_id`, que é o `leadId`
 *    do turno — `job.contact_id`): `origin` + `campaign_id`. É a origem
 *    autoritativa, e a campanha é a do SDR do tenant.
 * 2. Sem item: a etiqueta `lead_site_fralib` na ficha do contato
 *    (`contacts.tags`, em minúscula como as demais etiquetas) — o lead de
 *    site gerado que nunca passou pela fila.
 *
 * Sem item e sem etiqueta, a origem é desconhecida e o turno segue pela
 * régua do número, como antes.
 *
 * ═══ De onde sai o agente, por origem — sem id fixo de agente ═══
 *
 * - `site_gerado` / `contato_indicado`: o agente da CAMPANHA do item
 *   (`config.agent_id`, lido por `lerAgenteDaCampanha`) — o SDR do próprio
 *   tenant, a mesma fonte que a fila usa desde o conserto multi-tenant
 *   (05/dez/2026). Sem agente na campanha, cai no membro do roteador.
 * - `hunter_b2b` — e site sem agente na campanha: o MEMBRO do roteador cuja
 *   intenção é a da origem (`membroDaOrigem`).
 *
 * ═══ LIMITAÇÃO — não há campo de papel no produto ═══
 *
 * `ai_agents.kind` só aceita `'rag_bot'`/`'mcp_agent'` (migration 0023) e o
 * `intent_name` do membro é texto livre digitado por quem configura o
 * roteador (migration 0085; a tela pede "um nome curto para a intenção") —
 * não existe chave canônica para "o B2B" ou "o SDR" em nenhuma org. O que
 * existe de estável é o TEXTO do membro do roteador-modelo da FraLib,
 * clonado verbatim para cada tenant novo (`provision_tenant.py` copia a
 * linha do membro do tenant 2 trocando só o `agent_id`): B2B =
 * "Prospeccao B2B & Parcerias Estrategicas", SDR = "Venda de Sites para
 * Negócios Locais" (AUDITORIA-PR8.md §3). A palavra de
 * `PALAVRA_DA_ORIGEM_NO_ROTEADOR` casa com esse texto — primeiro no NOME
 * da intenção, depois na DESCRIÇÃO — e o degrau falha ABERTO quando nada
 * casa: o turno segue pela régua do número, como antes. Se a org renomear
 * o membro, o degrau deixa de enxergá-lo; o conserto durável é um campo de
 * papel no agente ou uma regra de origem declarada no roteador (item
 * futuro, com migration + tela).
 *
 * ═══ Leitura por turno, sem carimbo ═══
 *
 * Como os degraus de campanha e da fila: `select` puro, com teto de 500 ms
 * (o mesmo de `agente-da-fila.ts`), sem escrita e sem estado a gastar. O
 * turno adiado pela janela anti-ban não tira a conversa do agente, e a
 * troca explícita de agente no meio da conversa tem a MESMA ressalva do
 * degrau 0c (o degrau vale em todo turno da conversa do lead; a passagem
 * grava `active_ai_agent_id`, mas este degrau — como o 0c — não a consulta).
 *
 * O que NÃO passa por aqui:
 * - lead sem item de fila e sem etiqueta: origem desconhecida, `null`;
 * - item com `origin` fora da lista (`site_gerado`, `hunter_b2b`,
 *   `contato_indicado`): `null`, como se não houvesse item;
 * - item antigo com `contact_id` NULL: não casa com o contato, `null`;
 * - agente sem versão publicada: quem chama (`resolve-turn-agent.ts`)
 *   devolve `null` em `_loadAgentById` e o turno segue pela régua do
 *   número (falha aberta);
 * - agente de outra organização: o `_loadAgentById` filtra por
 *   `organization_id`;
 * - dono humano, silêncio, opt-out: a régua de elegibilidade barra ANTES,
 *   no drain e no início do turno — este degrau não tem como passar por
 *   cima dela, porque nem chega a rodar.
 */
import type pg from "pg";

import type { OrigemFilaB2B } from "@/lib/prospecting/fila-b2b-regras";

import type { LoadedRouter, RouterMember } from "./router-config";

/**
 * Teto de tempo da consulta — o mesmo de `agente-da-fila.ts`.
 *
 * Um `await` sem limite no caminho quente do agente é defeito por si só:
 * num dia de banco lento ou de lock preso, ele seguraria o TURNO INTEIRO
 * — a pessoa fica sem resposta por causa de um enfeite de roteamento. Meio
 * segundo é muito mais que as leituras indexadas daqui precisam, e estourar
 * aqui só significa seguir pela régua do número.
 */
const TETO_MS = 500;

/** A etiqueta que marca o lead de site gerado na ficha do contato. */
export const ETIQUETA_SITE_GERADO = "lead_site_fralib";

/** As origens que `prospecting_queue_items.origin` pode carregar (CHECKs da 9517 e da 9527). */
const ORIGENS_VALIDAS: ReadonlySet<string> = new Set(["site_gerado", "hunter_b2b", "contato_indicado"]);

export interface OrigemDoLead {
  origin: OrigemFilaB2B;
  /** A campanha do item mais recente do lead — `null` quando a origem veio da etiqueta. */
  campaignId: string | null;
}

/**
 * A origem do lead desta conversa, se conhecida — ou `null`.
 *
 * `null` em qualquer dúvida: sem item e sem etiqueta, origem inválida,
 * erro de consulta, ou banco que demorou demais. Falhar aqui não pode
 * calar o atendimento — o turno segue pela régua normal (roteador, agente
 * do número, genérico).
 */
export async function origemDoLeadDaConversa(
  db: Pick<pg.Pool, "query">,
  tenantId: string,
  /** O CONTATO (`job.contact_id`), como no resto do turno. */
  leadId: string,
): Promise<OrigemDoLead | null> {
  return comTeto(async () => {
    // 1) O item da fila mais recente do contato — a origem autoritativa, com
    // a campanha. O mais recente vence: é o da abordagem que está valendo —
    // o follow-up carrega a mesma origem e a mesma campanha, então a ordem
    // não troca o dono.
    const item = await db.query<{ origin: string | null; campaign_id: string | null }>(
      `select origin, campaign_id
         from prospecting_queue_items
        where organization_id = $1 and contact_id = $2
        order by created_at desc
        limit 1`,
      [tenantId, leadId],
    );
    const linha = item.rows[0];
    if (linha !== undefined && typeof linha.origin === "string" && ORIGENS_VALIDAS.has(linha.origin)) {
      return { origin: linha.origin as OrigemFilaB2B, campaignId: linha.campaign_id ?? null };
    }
    // 2) Sem item: a etiqueta de site gerado na ficha do contato.
    const contato = await db.query<{ tags: unknown }>(
      `select tags from contacts where organization_id = $1 and id = $2 limit 1`,
      [tenantId, leadId],
    );
    const tags = contato.rows[0]?.tags;
    if (Array.isArray(tags) && tags.includes(ETIQUETA_SITE_GERADO)) {
      return { origin: "site_gerado", campaignId: null };
    }
    return null;
  });
}

/**
 * A PALAVRA QUE IDENTIFICA O PAPEL DO MEMBRO NO ROTEADOR, POR ORIGEM.
 *
 * Ver a seção LIMITAÇÃO no cabeçalho: não há campo de papel no produto, e
 * o que existe de estável é o texto do membro do roteador-modelo da FraLib
 * (B2B = "Prospeccao B2B & Parcerias Estrategicas", SDR = "Venda de Sites
 * para Negócios Locais"). A palavra casa com esse texto — sem acento, sem
 * maiúscula — no nome da intenção ou na descrição. O indicado usa a mesma
 * palavra do site: é o SDR do lead original que o indicou.
 */
export const PALAVRA_DA_ORIGEM_NO_ROTEADOR: Record<OrigemFilaB2B, string> = {
  hunter_b2b: "b2b",
  site_gerado: "site",
  contato_indicado: "site",
};

function normalizar(texto: string): string {
  return texto
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

/**
 * O membro do roteador que atende esta origem, ou `null`.
 *
 * Duas passadas, na ordem dos membros (a mesma do loader): primeiro o NOME
 * da intenção — a chave que o classificador usa —, depois a DESCRIÇÃO (o
 * texto do modelo clonado). Nada casou ⇒ `null`, e quem chama segue pela
 * régua do número: renomear o membro desliga o degrau, nunca sequestra a
 * conversa para o agente errado.
 */
export function membroDaOrigem(router: LoadedRouter, origin: OrigemFilaB2B): RouterMember | null {
  const palavra = PALAVRA_DA_ORIGEM_NO_ROTEADOR[origin];
  if (palavra === undefined) return null;
  const casa = (texto: string | null | undefined): boolean =>
    typeof texto === "string" && normalizar(texto).includes(palavra);
  return (
    router.members.find((m) => casa(m.intentName)) ?? router.members.find((m) => casa(m.intentDescription)) ?? null
  );
}

/**
 * CORRE A CONSULTA COM TETO DE TEMPO, e transforma qualquer dúvida em `null`.
 *
 * Espelha `comTeto` de `agente-da-fila.ts`: `Promise.race` e não
 * `statement_timeout` — o teto tem de valer também quando a conexão nem
 * chega a ser obtida (pool esgotado), que é exatamente o caso em que o
 * turno ficaria pendurado. Falhar aqui não pode calar o atendimento — quem
 * chama segue pela régua do número.
 */
async function comTeto<T>(consulta: () => Promise<T | null>): Promise<T | null> {
  try {
    return await Promise.race([
      consulta(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), TETO_MS)),
    ]);
  } catch {
    return null;
  }
}
