/**
 * Freio preventivo do WhatsApp — a DECISÃO PURA (28/dez/2026, ordem do dono).
 *
 * O circuito de saúde já existia (`circuit.ts`) e já segurava o número por
 * block/response rate. O que faltava era enxergar o risco ANTES do bloqueio:
 * ack0 repetido (enviou e não entregou), erro de envio repetido, sessão
 * caindo e voltando, rajada proativa e número novo mandando volume de número
 * velho. Este módulo só decide, a partir de sinais já medidos no banco —
 * quem mede é o tick (`computePreventiveSignals`), quem segura é o MESMO
 * hold de saúde, e quem barra na porta é `sendMessageHandler`. Nenhuma regra
 * nova por cima da antiga: é o mesmo freio, com olhos novos.
 *
 * A pausa é só do PROATIVO (abordagem, follow-up, guia, oferta, campanha —
 * quem não escreveu nas últimas 24h). Responder quem escreveu é conversa
 * ativa e continua saindo: é o serviço, e segurar a resposta não protege o
 * número. Envio humano manual também não é barrado — a mão do dono no
 * próprio número não é blast.
 *
 * Fail-closed: sinal desconhecido não vira "pode mandar". Quem chama trata
 * leitura indisponível como pausa do proativo (ver a porta de envio).
 */
import type { FreioPreventivoReason, HealthKnobs } from './defaults';

/** Sinais medidos do número — contagens cruas, sem regra dentro. */
export interface SinaisDoNumero {
  /** Envios maduros na janela (idade >= ackMatureMs), base do ack0. */
  matureSends: number;
  /** Maduros sem entrega: ack<=0 e status diferente de failed. */
  undelivered: number;
  /** Tentativas de envio na janela (todas). */
  attempts: number;
  /** Erros de envio na janela: status failed ou ack<0. */
  sendErrors: number;
  /** Saídas de WORKING na janela (event_log channel_session.status_changed). */
  sessionExitsWindow: number;
  /** Saídas de WORKING nas últimas 24h. */
  sessionExits24h: number;
  /** Envios proativos na última hora. */
  proactiveLastHour: number;
  /** Envios totais nas últimas 24h. */
  sends24h: number;
  /** Idade do número em dias (ativação conhecida ou criação da sessão). */
  ageDays: number;
  /** Outras sessões WORKING com o MESMO número (arquivada viva conta). */
  duplicateWorkingSessions: number;
  /** Conversas distintas com envio maduro sem entrega. */
  undeliveredConversations: number;
  /** Quedas abruptas WORKING→FAILED/SCAN_QR em 24h (conflict, sem aviso). */
  abruptExits24h: number;
  /** Transições de status em 24h (flapping de restart). */
  transitions24h: number;
  /** Conversas proativas distintas abertas em 24h. */
  proactiveConversations24h: number;
  /** Throttle configurado do número (ms); null = default do pacing. */
  throttleMs: number | null;
}

export interface DecisaoDoFreio {
  reason: FreioPreventivoReason;
  /** pausa = proativo parado; desacelera = teto menor + espaçamento maior. */
  nivel: 'pausa' | 'desacelera';
  /** Números do episódio, para o alerta — contagem, nunca conteúdo/PII. */
  detalhe: Record<string, number>;
}

/**
 * Qual sinal arma o freio, na ordem do mais grave para o menos. `null` =
 * número limpo nesta janela. Amostra rasa nunca dispara: cada sinal tem
 * mínimo próprio nos knobs, porque 2 ack0 em 3 envios é ruído, não queima.
 */
export function decidirFreioPreventivo(
  sinais: SinaisDoNumero,
  k: HealthKnobs,
): DecisaoDoFreio | null {
  if (sinais.duplicateWorkingSessions >= 1) {
    // Um número, uma sessão. Duas WORKING com o mesmo número (a arquivada
    // viva no canal é o caso real de 28/dez/2026) é a repetição do episódio
    // de 23/dez: as duas brigam pelo aparelho e o WhatsApp derruba. Pausa o
    // proativo das duas até resolver — sem derrubar sessão de ninguém.
    return {
      reason: 'numero_duplicado',
      nivel: 'pausa',
      detalhe: { sessoes_duplicadas: sinais.duplicateWorkingSessions },
    };
  }
  if (
    sinais.matureSends >= k.ackMinSends &&
    sinais.undeliveredConversations >= k.ackMinConversations &&
    sinais.undelivered >= k.ackMinUndelivered &&
    sinais.undelivered / sinais.matureSends >= k.ackUndeliveredRate
  ) {
    return {
      reason: 'ack_sem_entrega',
      nivel: 'pausa',
      detalhe: { sem_entrega: sinais.undelivered, envios: sinais.matureSends },
    };
  }
  if (
    sinais.attempts >= k.sendErrorMinSends &&
    sinais.sendErrors >= k.sendErrorMinErrors &&
    sinais.sendErrors / sinais.attempts >= k.sendErrorRate
  ) {
    return {
      reason: 'erro_envio',
      nivel: 'pausa',
      detalhe: { erros: sinais.sendErrors, tentativas: sinais.attempts },
    };
  }
  if (
    sinais.sessionExits24h >= k.sessionExits24h ||
    sinais.sessionExitsWindow >= k.sessionExitsWindow ||
    sinais.abruptExits24h >= k.abruptExits24h
  ) {
    return {
      reason: 'sessao_instavel',
      nivel: 'pausa',
      detalhe: { quedas_24h: sinais.sessionExits24h, quedas_janela: sinais.sessionExitsWindow },
    };
  }
  if (sinais.proactiveLastHour >= k.proactiveBurstPerHour) {
    return { reason: 'rajada_proativa', nivel: 'pausa', detalhe: { proativos_1h: sinais.proactiveLastHour } };
  }
  if (sinais.ageDays < k.newNumberAgeDays && sinais.sends24h >= k.newNumberDailySends) {
    return {
      reason: 'numero_novo_volume',
      nivel: 'pausa',
      detalhe: { envios_24h: sinais.sends24h, idade_dias: Math.floor(sinais.ageDays) },
    };
  }
  // Camada mole: nenhum sinal sozinho pausa, mas a soma desacelera. É o
  // caso da central com teto estourado + quedas no mesmo dia, e do trial
  // com throttle de 15s mandando proativo como número formado.
  const moles = [
    sinais.undeliveredConversations >= k.ackMinConversations,
    sinais.sessionExits24h >= 2,
    sinais.abruptExits24h >= 1,
    sinais.transitions24h >= k.transitions24hFlapping,
    sinais.proactiveConversations24h > k.proactiveConversationsCeiling24h,
    sinais.ageDays < k.trialAgeDays &&
      (sinais.throttleMs ?? 0) < k.trialThrottleMaxMs &&
      sinais.proactiveConversations24h >= 5,
  ].filter(Boolean).length;
  if (moles >= k.softSignalsToSlow) {
    return { reason: 'risco_combinado', nivel: 'desacelera', detalhe: { sinais: moles } };
  }
  return null;
}

/**
 * Este envio é PROATIVO? Não-humano falando com quem não escreveu nas
 * últimas 24h (ou nunca escreveu). É a mesma régua que mede o sinal de
 * rajada no SQL do tick — uma definição só, dos dois lados.
 */
export const JANELA_CONVERSA_ATIVA_MS = 86_400_000;

export function ehEnvioProativo(entrada: {
  actorType: string;
  lastInboundAt: Date | null;
  agora: Date;
}): boolean {
  if (entrada.actorType === 'user') return false;
  if (!entrada.lastInboundAt) return true;
  return entrada.agora.getTime() - entrada.lastInboundAt.getTime() > JANELA_CONVERSA_ATIVA_MS;
}

/**
 * A retomada gradual ainda vale? Depois que o hold preventivo sai (manual ou
 * cool-down com sinal limpo), o número volta com teto menor e espaçamento
 * maior por `resumeWindowMs` — a fila represada NÃO sai em rajada.
 */
export function retomadaGradualAte(liberadoEm: Date, k: HealthKnobs): Date {
  return new Date(liberadoEm.getTime() + k.resumeWindowMs);
}

export type DecisaoDaRetomada =
  | { liberado: true }
  | { liberado: false; liberaEm: Date; motivo: 'teto_retomada' | 'espacamento_retomada' };

/**
 * Dentro da retomada, conversa proativa NOVA respeita teto e espaçamento.
 * Bolha seguinte da MESMA conversa não é conversa nova: quem chamou passa
 * `mesmaConversaRecente` e ela sai — pausar no meio da sequência de boas-
 * vindas/abordagem trocaria proteção por mensagem cortada.
 */
export function decidirRetomada(entrada: {
  agora: Date;
  retomadaAte: Date;
  /** Conversas proativas novas já abertas desde a liberação. */
  conversasNovasNaRetomada: number;
  /** Última conversa proativa nova aberta, se houve. */
  ultimaConversaNovaEm: Date | null;
  mesmaConversaRecente: boolean;
  knobs: HealthKnobs;
}): DecisaoDaRetomada {
  if (entrada.agora.getTime() >= entrada.retomadaAte.getTime()) return { liberado: true };
  if (entrada.mesmaConversaRecente) return { liberado: true };
  if (entrada.conversasNovasNaRetomada >= entrada.knobs.resumeProactiveCap) {
    return { liberado: false, liberaEm: entrada.retomadaAte, motivo: 'teto_retomada' };
  }
  if (entrada.ultimaConversaNovaEm) {
    const liberaEm = new Date(entrada.ultimaConversaNovaEm.getTime() + entrada.knobs.resumeSpacingMs);
    if (liberaEm.getTime() > entrada.agora.getTime()) {
      return { liberado: false, liberaEm, motivo: 'espacamento_retomada' };
    }
  }
  return { liberado: true };
}

/** Número mascarado para alerta/log: só os 4 últimos dígitos, nunca o inteiro. */
export function mascararNumero(phoneNumber: string | null | undefined): string {
  const digitos = (phoneNumber ?? '').replace(/\D/g, '');
  return digitos.length >= 4 ? `••••${digitos.slice(-4)}` : 'número sem identificação';
}
