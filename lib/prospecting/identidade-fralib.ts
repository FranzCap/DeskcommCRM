/**
 * IDENTIDADE DO LEAD FRALIB NO NASCIMENTO (28/dez/2026).
 *
 * O lote manual `teste_vendedor_100` (tenant 6, 15:56) criou 23 cards e
 * itens de fila sem `crm_leads.external_id` nem
 * `custom_fields.fralib_lead_id` — o vigia de elegibilidade estacionou os
 * 14 pendentes com `sem_identidade_lead` (fail-closed, certo), porque a
 * identidade nunca foi gravada na origem.
 *
 * A regra genérica, num lugar só: lead FraLib nasce com as DUAS marcas,
 * sempre derivadas uma da outra —
 *   external_id = `fralib_lead_<lead_id>`
 *   custom_fields.fralib_lead_id = `<lead_id>`
 * Quem manda só uma das duas ganha a outra; quem manda as duas
 * DIVERGENTES é recusado (identidade divergente nunca vira card nem item
 * de fila). O `external_id` do evento de falha
 * (`fralib_lead_<id>_falha_<job>`) NÃO é identidade de card.
 */

const PREFIXO = "fralib_lead_";
/** UUID da FraLib ou id numérico legado; sem `_` (o sufixo `_falha_` fica fora). */
const LEAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;

export function leadIdFralibValido(valor: unknown): string | null {
  const texto =
    typeof valor === "string" || typeof valor === "number" ? String(valor).trim() : "";
  return LEAD_ID_RE.test(texto) ? texto : null;
}

/** `fralib_lead_<lead_id>` -> `<lead_id>`; qualquer outra forma -> null. */
export function extrairLeadIdDoExternalId(
  externalId: string | null | undefined,
): string | null {
  const texto = String(externalId ?? "").trim();
  if (!texto.startsWith(PREFIXO)) return null;
  return leadIdFralibValido(texto.slice(PREFIXO.length));
}

export interface IdentidadeFralib {
  fralibLeadId: string;
  externalId: string;
}

export type ResolucaoIdentidadeFralib =
  | { ok: true; identidade: IdentidadeFralib | null }
  | { ok: false; motivo: "identidade_lead_divergente" };

/**
 * Resolve a identidade a partir do que o nascimento trouxe. Sem nenhuma
 * marca -> `identidade: null` (lead que não é FraLib segue como antes).
 * Uma marca só -> a outra é derivada. Duas marcas divergentes -> recusa.
 */
export function resolverIdentidadeFralib(input: {
  externalId?: string | null;
  fralibLeadId?: unknown;
}): ResolucaoIdentidadeFralib {
  const doExternal = extrairLeadIdDoExternalId(input.externalId);
  const doCampo = leadIdFralibValido(input.fralibLeadId);
  if (doExternal && doCampo && doExternal !== doCampo) {
    return { ok: false, motivo: "identidade_lead_divergente" };
  }
  const fralibLeadId = doExternal ?? doCampo;
  if (!fralibLeadId) return { ok: true, identidade: null };
  return {
    ok: true,
    identidade: { fralibLeadId, externalId: `${PREFIXO}${fralibLeadId}` },
  };
}
