/**
 * Nome PÚBLICO do agente: o único nome que pode chegar ao cliente.
 *
 * O nome do registro (`ai_agents.name`) precisa ser único na organização e
 * por isso carrega distinção interna em instalações reais ("SDR ... Tenant
 * 153 [A/B B]"). Esse nome também vira autor no histórico e assinatura; o
 * modelo lê o histórico e copia o rótulo como se fosse a própria identidade
 * (caso Davi, 28/dez/2026). A distinção interna fica em config/descrição;
 * fala, histórico e assinatura usam `config.nome_publico`/`public_name`.
 */

const INTERNO =
  /\btenant\s*\d+\b|\bSDR\b|\bB2B\b|\[A\/B\b|\bA\/B\s*[AB]\b|\bexperimento\b|\bSuperAdmin\b|\bSaaS\b/i;
const DESCRITIVO =
  /^(agente|central|concierge|roteador|fila|whatsapp)\b/i;

function texto(valor: unknown): string | null {
  if (typeof valor !== "string") return null;
  const limpo = valor.trim().replace(/\s+/g, " ");
  return limpo.length > 0 ? limpo : null;
}

/** True quando o nome carrega vocabulário interno e não pode ser falado. */
export function nomeInternoDeAgente(nome: string | null | undefined): boolean {
  const limpo = texto(nome);
  return limpo !== null && (INTERNO.test(limpo) || DESCRITIVO.test(limpo));
}

/**
 * Extrai o nome de gente de um rótulo antigo, ou null quando só há rótulo
 * interno. "Gabriel [A/B B]" -> "Gabriel"; "Franz SDR (...)" -> "Franz";
 * "SDR ... Tenant 153 [A/B B]" -> null (o prompt/config traz o nome real).
 */
export function nomeHistoricoSeguro(nome: string | null | undefined): string | null {
  const limpo = texto(nome);
  if (limpo === null) return null;
  if (!nomeInternoDeAgente(limpo)) return limpo;
  const primeiro = limpo.split(" ")[0]?.replace(/[^\p{L}'-]/gu, "") ?? "";
  if (
    primeiro.length >= 2 &&
    !DESCRITIVO.test(primeiro) &&
    !/^(SDR|B2B)$/i.test(primeiro)
  ) {
    return primeiro;
  }
  return null;
}

/** Nome público configurado; sem config, só aceita nome de registro seguro. */
export function nomePublicoDoAgente(
  nomeRegistro: string | null | undefined,
  config: unknown,
): string | null {
  if (config !== null && typeof config === "object") {
    const cfg = config as Record<string, unknown>;
    const publico = texto(cfg.nome_publico) ?? texto(cfg.public_name);
    if (publico !== null && !nomeInternoDeAgente(publico)) return publico;
  }
  return nomeHistoricoSeguro(nomeRegistro);
}
