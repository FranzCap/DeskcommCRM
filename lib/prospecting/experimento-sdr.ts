/**
 * Experimento A/B do SDR (dono, 22/dez/2026): A = script por etapas;
 * B = decisão sem risco (saturação, site pronto, ver sem custo, publicar
 * tem custo). A alocação é estável por contato dentro da org: o mesmo
 * lead cai sempre no mesmo braço, mesmo se reenfileirar. Follow-up herda
 * o agente do item inicial e nunca re-sorteia.
 *
 * A config vive na campanha (`config.experimento_sdr`), sem migration:
 * o teto diário continua sendo o da campanha (A+B não dobram volume) e
 * desligar é `ativo=false`, sem deploy.
 */
export interface ExperimentoSdr {
  ativo: boolean;
  agentIdB: string;
  pctB: number;
}

export type VarianteSdr = "A" | "B";

export function lerExperimentoSdr(config: unknown): ExperimentoSdr | null {
  if (!config || typeof config !== "object" || Array.isArray(config)) return null;
  const bruto = (config as Record<string, unknown>).experimento_sdr;
  if (!bruto || typeof bruto !== "object" || Array.isArray(bruto)) return null;
  const e = bruto as Record<string, unknown>;
  const agentIdB = typeof e.agent_id_b === "string" ? e.agent_id_b.trim() : "";
  if (!agentIdB) return null;
  const pctBruto = Number(e.pct_b ?? 50);
  const pctB = Number.isFinite(pctBruto)
    ? Math.min(100, Math.max(0, Math.floor(pctBruto)))
    : 50;
  return { ativo: e.ativo === true, agentIdB, pctB };
}

/** Hash estável (cyrb53) — determinístico entre processos e deploys. */
export function hashEstavel(texto: string): number {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < texto.length; i++) {
    const ch = texto.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

export function varianteDoContato(input: {
  organizationId: string;
  contactId: string | null;
  leadId: string;
  pctB: number;
}): VarianteSdr {
  const chave = `sdr_ab_saturacao_20261222:${input.organizationId}:${input.contactId ?? input.leadId}`;
  return hashEstavel(chave) % 100 < input.pctB ? "B" : "A";
}

/**
 * Agente do item no enqueue. Só `site_gerado` entra no experimento;
 * hunter/indicado seguem o agente resolvido de hoje. Follow-up herda o
 * agente informado quando ele é A ou B da campanha (única exceção à
 * regra "chamador não manda", estreita e validada).
 */
export function agenteDoEnqueue(input: {
  origin: string;
  finalidade: string;
  agenteResolvido: string | null;
  agenteInformado?: string | null;
  experimento: ExperimentoSdr | null;
  organizationId: string;
  contactId: string | null;
  leadId: string;
}): { agentId: string | null; variante: VarianteSdr | null } {
  const exp = input.experimento;
  if (!exp?.ativo || input.origin !== "site_gerado" || !input.agenteResolvido)
    return { agentId: input.agenteResolvido, variante: null };
  const agenteA = input.agenteResolvido;
  if (input.finalidade === "followup") {
    if (input.agenteInformado === exp.agentIdB)
      return { agentId: exp.agentIdB, variante: "B" };
    if (input.agenteInformado === agenteA)
      return { agentId: agenteA, variante: "A" };
    return { agentId: agenteA, variante: "A" };
  }
  const variante = varianteDoContato({
    organizationId: input.organizationId,
    contactId: input.contactId,
    leadId: input.leadId,
    pctB: exp.pctB,
  });
  return {
    agentId: variante === "B" ? exp.agentIdB : agenteA,
    variante,
  };
}

/**
 * Agente do item no tick: respeita a alocação gravada quando ela é A ou
 * B da campanha; qualquer outro valor re-resolve como hoje (cura item
 * antigo com agente de outra org/origem).
 */
export function agenteDoTick(input: {
  agenteGravado: string | null;
  agenteResolvido: string | null;
  experimento: ExperimentoSdr | null;
}): string | null {
  const exp = input.experimento;
  if (
    exp?.ativo &&
    input.agenteGravado &&
    (input.agenteGravado === exp.agentIdB ||
      input.agenteGravado === input.agenteResolvido)
  )
    return input.agenteGravado;
  return input.agenteResolvido;
}

/** Variante pelo prompt publicado (marcador do clone B). */
export function varianteDoPrompt(systemPrompt: string | null | undefined): VarianteSdr {
  return systemPrompt?.includes("EXPERIMENTO B — DECISAO SEM RISCO") ||
    systemPrompt?.includes("EXPERIMENTO B — DECISÃO SEM RISCO")
    ? "B"
    : "A";
}
