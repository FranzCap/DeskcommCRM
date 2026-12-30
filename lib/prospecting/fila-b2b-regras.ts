/**
 * Regras puras da Fila B2B unificada de prospecção (PRD 2026-11-28).
 *
 * Centraliza prioridades, isolamento por tenant,
 * cadência anti-ban (lotes, jitter em segundos, janela America/Sao_Paulo) e
 * redação de PII para logs.
 */

export type OrigemFilaB2B = "site_gerado" | "hunter_b2b" | "contato_indicado";

export const PRIORIDADE_POR_ORIGEM: Record<OrigemFilaB2B, number> = {
  site_gerado: 10,
  hunter_b2b: 5,
  // Indicado: mesma prioridade do site_gerado — o site do lead original já
  // está pronto e a pessoa foi indicada por quem está na conversa, não é
  // uma caçada fria.
  contato_indicado: 10,
};

/**
 * Bônus de prioridade do follow-up (fila única, item 3): ordena os
 * follow-ups ENTRE SI por origem. NÃO passa mais na frente da abordagem:
 * prioridade é dos novos (dono, 14/dez/2026) — a reserva ordena por
 * finalidade primeiro (abordagem antes de follow-up), porque com o bônus
 * decidindo tudo o follow-up comia o teto diário inteiro e a abordagem de
 * site novo morria de fome.
 */
export const BONUS_PRIORIDADE_FOLLOWUP = 100;

/**
 * O AGENTE QUE ESCREVE A ABORDAGEM DE CADA ORIGEM (rewire, 03/dez/2026).
 *
 * A fila é dona de tempo/ordem/ritmo; o agente é dono do texto e da resposta.
 * Site é venda do site pronto (SDR); hunter é venda da FraLib em si (B2B).
 * Boas-vindas (SaaS) e suporte ficam FORA da fila e não aparecem aqui.
 *
 * Fail-closed: origem sem agente NÃO tem fallback para o SDR — quem chama
 * `agentePorOrigem` recebe `null` e o item falha, em vez de sair com o agente
 * errado (foi assim que os 240 itens hunter nasceram como SDR).
 */
export const AGENTE_POR_ORIGEM: Record<OrigemFilaB2B, string> = {
  site_gerado: "22222222-2222-4222-2222-222222222222",
  hunter_b2b: "b2b00000-0000-4000-a000-000000000001",
  // Contato passado: quem escreve é o SDR do tenant (o mesmo da campanha do
  // lead original) — a indicação chega de uma conversa de prospecção, não de
  // uma caçada. Sem agente na campanha, o SDR do mapa é o fallback.
  contato_indicado: "22222222-2222-4222-2222-222222222222",
};

export function agentePorOrigem(origin: OrigemFilaB2B): string | null {
  return AGENTE_POR_ORIGEM[origin] ?? null;
}

/**
 * O AGENTE QUE ESCREVE A ABORDAGEM, POR ORG (conserto do travamento
 * multi-tenant, dez/2026).
 *
 * `site_gerado`: o agente é o da CAMPANHA do item (`config.agent_id`) — o
 * SDR do próprio tenant, provisionado junto com a campanha. Sem agente na
 * campanha, cai para o mapa fixo (tenant 2). `contato_indicado`: igual ao
 * site — o SDR é o da campanha do lead original, resolvida pela ferramenta
 * que enfileira o indicado. `hunter_b2b`: o agente da
 * campanha NÃO vale — as campanhas de hunter do tenant 2 carregam o SDR no
 * `config.agent_id` (258 itens hunter na 46facf0b) e o hunter é escrito pelo
 * B2B. O hunter continua no mapa fixo até existir uma fonte por org para o
 * agente B2B (o hunter multi-tenant segue bloqueado na ingestão por
 * `validarOrigemParaTenant`).
 */
export function resolverAgenteDaFila(
  agenteDaCampanha: string | null | undefined,
  origin: OrigemFilaB2B,
): string | null {
  if ((origin === "site_gerado" || origin === "contato_indicado") && agenteDaCampanha)
    return agenteDaCampanha;
  return agentePorOrigem(origin);
}

/** Finalidade do item da fila: primeira abordagem ou follow-up dela. */
export type FinalidadeFilaB2B = "abordagem_inicial" | "followup";

/** Follow-up: 2 dias depois do envio, se não responder (decisão do usuário, 03/dez/2026). */
export const DIAS_ENTRE_ABORDAGEM_E_FOLLOWUP = 2;

export interface ChannelKnobsJanela {
  window_start_hour?: number | null;
  window_end_hour?: number | null;
  allow_sunday?: boolean | null;
  /** Dias em que a prospecção pode abordar (JS dom=0..sáb=6). Quando presente, é a lista que decide — `allow_sunday` nem entra. */
  prospeccao_dias?: number[] | null;
}

export function validarOrigemParaTenant(tenantId: number, origin: OrigemFilaB2B): boolean {
  // O indicado vale para qualquer tenant: é a mesma abordagem do site pronto
  // do lead original, só que endereçada ao decisor que passaram na conversa.
  if (origin === "contato_indicado") return true;
  if (tenantId === 2) return true;
  return origin === "site_gerado";
}

export function gerarIdempotencyKey(
  tenantId: number,
  origin: OrigemFilaB2B,
  leadId: string,
  finalidade = "abordagem_inicial",
): string {
  return `${tenantId}:${origin}:${leadId}:${finalidade}`;
}

export function sortearInteiroInclusivo(min: number, max: number, rng: () => number = Math.random): number {
  const lo = Math.ceil(min);
  const hi = Math.floor(max);
  return Math.floor(rng() * (hi - lo + 1)) + lo;
}

/** Intervalo entre mensagens: 180 a 240 segundos, evitando múltiplos exatos de 60s. */
export function sortearIntervaloMensagemSegundos(rng: () => number = Math.random): number {
  let s = sortearInteiroInclusivo(180, 240, rng);
  if (s % 60 === 0) s = s === 240 ? 237 : s + 7;
  return s;
}

/**
 * Intervalo entre mensagens com os knobs do canal: `throttle` (mínimo) +
 * jitter aleatório até `jitter`, com o mesmo nudge anti-padrão (nunca
 * múltiplo exato de 60s). Sem knobs, vale o de sempre (180–240s).
 */
export function sortearIntervaloComKnobs(
  throttleSegundos: number,
  jitterSegundos: number,
  rng: () => number = Math.random,
): number {
  const throttle = Number.isInteger(throttleSegundos) && throttleSegundos >= 30 ? throttleSegundos : 180;
  const jitter = Number.isInteger(jitterSegundos) && jitterSegundos >= 0 ? jitterSegundos : 60;
  let s = throttle + sortearInteiroInclusivo(0, jitter, rng);
  if (s % 60 === 0) s += 7;
  return s;
}

/** Pausa entre lotes: 600 a 900 segundos (10 a 15 minutos), nunca exata em minutos cheios. */
export function sortearPausaLoteSegundos(rng: () => number = Math.random): number {
  let s = sortearInteiroInclusivo(600, 900, rng);
  if (s % 60 === 0) s = s === 900 ? 893 : s + 11;
  return s;
}

/**
 * Garante que o próximo envio nunca caia no mesmo minuto (MM) nem no mesmo segundo (SS)
 * do envio/janela anterior, adicionando um deslocamento humano em segundos.
 */
export function garantirMinutoESegundoDiferentes(
  candidato: Date,
  anterior?: Date | null,
  rng: () => number = Math.random,
): Date {
  if (!anterior) return candidato;
  let atual = new Date(candidato.getTime());
  const antMin = anterior.getUTCMinutes();
  const antSec = anterior.getUTCSeconds();
  for (let i = 0; i < 10; i++) {
    if (atual.getUTCMinutes() !== antMin && atual.getUTCSeconds() !== antSec) {
      return atual;
    }
    const delta = sortearInteiroInclusivo(17, 53, rng);
    atual = new Date(atual.getTime() + delta * 1000);
  }
  return atual;
}

/** Primeiro lote = 3 mensagens; segundo lote em diante = 2 ou 3 mensagens. */
export function sortearTamanhoLote(batchNumber: number, rng: () => number = Math.random): number {
  if (batchNumber <= 1) return 3;
  return sortearInteiroInclusivo(2, 3, rng);
}

function partesEmSaoPaulo(data: Date): { weekday: number; hour: number; minute: number; second: number } {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = fmt.formatToParts(data);
  const map: Record<string, string> = {};
  for (const p of parts) map[p.type] = p.value;
  const weekdayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  return {
    weekday: weekdayMap[map.weekday ?? "Mon"] ?? 1,
    hour: Number(map.hour ?? 0) % 24,
    minute: Number(map.minute ?? 0),
    second: Number(map.second ?? 0),
  };
}

export function janelaEnvioAbertaSaoPaulo(agora: Date, knobs?: ChannelKnobsJanela): boolean {
  const { weekday, hour } = partesEmSaoPaulo(agora);
  // Dias próprios da prospecção (0642): a lista decide; `allow_sunday` nem
  // entra — é o que permite responder domingo sem prospectar domingo.
  const dias = knobs?.prospeccao_dias;
  if (Array.isArray(dias) && dias.length > 0) {
    if (!dias.includes(weekday)) return false;
  } else {
    const allowSunday = knobs?.allow_sunday ?? false;
    if (weekday === 0 && !allowSunday) return false;
  }
  const start = knobs?.window_start_hour ?? 8;
  const end = knobs?.window_end_hour ?? 19;
  return hour >= start && hour < end;
}

/**
 * Calcula `next_send_at` somando `delaySegundos` e garantindo que o horário
 * resultante caia dentro da janela 08:00–19:00 America/Sao_Paulo (seg–sáb).
 */
export function calcularProximoEnvioNaJanela(
  agora: Date,
  delaySegundos: number,
  knobs?: ChannelKnobsJanela,
): Date {
  let candidato = new Date(agora.getTime() + delaySegundos * 1000);
  const start = knobs?.window_start_hour ?? 8;
  const allowSunday = knobs?.allow_sunday ?? false;
  const dias =
    Array.isArray(knobs?.prospeccao_dias) && (knobs?.prospeccao_dias?.length ?? 0) > 0 ? knobs?.prospeccao_dias : null;

  for (let i = 0; i < 48; i++) {
    if (janelaEnvioAbertaSaoPaulo(candidato, knobs)) {
      return candidato;
    }
    const { weekday, hour } = partesEmSaoPaulo(candidato);
    if (dias ? !dias.includes(weekday) : weekday === 0 && !allowSunday) {
      // Dia bloqueado: avança 24h mantendo aproximação e ajusta para início da janela
      candidato = new Date(candidato.getTime() + 12 * 3600 * 1000);
      continue;
    }
    if (hour < start) {
      const diffHoras = start - hour;
      candidato = new Date(candidato.getTime() + diffHoras * 3600 * 1000);
      continue;
    }
    // Passou do fim da janela (>= 19h): avança para a manhã seguinte
    candidato = new Date(candidato.getTime() + 13 * 3600 * 1000);
  }
  return candidato;
}

export function redigirTelefoneParaLog(phone: string | null | undefined): string {
  if (!phone) return "***";
  const digits = phone.replace(/\D/g, "");
  if (digits.length <= 4) return `***${digits}`;
  return `***${digits.slice(-4)}`;
}

/**
 * Quando o follow-up pode sair: `dias` depois do envio (knob da campanha,
 * default 2), caindo dentro da janela de envio. Se os dias caírem fora da
 * janela (fim de semana, depois das 19h), empurra para a próxima abertura —
 * o follow-up nunca sai fora do horário de abordagem.
 */
export function calcularFollowUpNaJanela(agora: Date, knobs?: ChannelKnobsJanela, dias = DIAS_ENTRE_ABORDAGEM_E_FOLLOWUP): Date {
  const diasValidos =
    Number.isInteger(dias) && dias >= 1 && dias <= 30 ? dias : DIAS_ENTRE_ABORDAGEM_E_FOLLOWUP;
  return calcularProximoEnvioNaJanela(agora, diasValidos * 86400, knobs);
}

/**
 * GATE GLOBAL DA FILA (30/dez/2026) — vale para todo tenant, toda origem.
 *
 * Medido: tenant 6 com 29 sites publicados sem abordagem e 282 leads em
 * `pendente_wpp` em 32 tenants, sem motivo gravado em lugar nenhum. As
 * quatro regras que fecham o buraco, num lugar só:
 *  1. `infinity` proibido: adiamento é sempre finito (piso 1 min, teto
 *     7 dias) — item adiado para sempre é item morto sem rastro;
 *  2. motivo obrigatório: todo adiamento/falha grava `last_error` + evento;
 *  3. rechecagem de WhatsApp antes do envio (no tick, não só no enqueue);
 *  4. fonte única do site publicado: `prospecting_queue_items.site_url`
 *     manda; o `custom_fields.site_url` do card é cópia, nunca vence.
 */

/** Teto de qualquer adiamento da fila: 7 dias. Acima disso é `infinity` disfarçado. */
export const TETO_ADIAMENTO_FILA_MS = 7 * 24 * 3600 * 1000;
/** Piso de adiamento: nunca devolve o item para o mesmo tick re-reservar. */
export const PISO_ADIAMENTO_FILA_MS = 60 * 1000;

/**
 * O adiamento FINITO que pode ser gravado em `next_send_at`. `null`,
 * data inválida e `infinity` viram amanhã (rechecagem em 24h, sem rajada:
 * o tick respeita janela, teto diário e cadência); passado vira o piso;
 * futuro além do teto é cortado no teto.
 */
export function adiamentoFinitoDaFila(ate: Date | null | undefined, agora: Date): Date {
  const base = agora.getTime();
  const alvo = ate instanceof Date ? ate.getTime() : Number.NaN;
  if (!Number.isFinite(alvo)) return new Date(base + 24 * 3600 * 1000);
  if (alvo <= base) return new Date(base + PISO_ADIAMENTO_FILA_MS);
  return new Date(Math.min(alvo, base + TETO_ADIAMENTO_FILA_MS));
}

/** Motivo gravável: nunca vazio — espera sem motivo é o defeito que isto fecha. */
export function motivoObrigatorioDaFila(motivo: string | null | undefined): string {
  const limpo = typeof motivo === "string" ? motivo.trim().slice(0, 300) : "";
  return limpo || "motivo_nao_informado";
}

/**
 * Site publicado válido: URL http(s) com host. É a régua do nascimento de
 * item `site_gerado` — sem site publicado não há abordagem de site, e o
 * item não nasce para estacionar em `pendente_wpp`.
 */
export function sitePublicadoValido(siteUrl: string | null | undefined): string | null {
  const texto = typeof siteUrl === "string" ? siteUrl.trim() : "";
  if (!texto) return null;
  try {
    const url = new URL(texto);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (!url.hostname.includes(".")) return null;
    return url.toString();
  } catch {
    return null;
  }
}
