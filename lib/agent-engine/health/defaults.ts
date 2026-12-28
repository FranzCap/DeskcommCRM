/**
 * Defaults CONSERVADORES do circuito de saúde do número (F2-26) — a FONTE ÚNICA dos
 * números do circuito (blueprint risco nº 1: block/response rate como circuito de
 * proteção contra ban; achado 5.2: knobs, nunca constantes). Irmão de
 * `pacing/defaults.ts` e `spinning/defaults.ts`: número que não seja identidade
 * aritmética mora AQUI ou vem de `channel_knobs.health_knobs`, jamais espalhado —
 * `scripts/lint-health.ts` reprova constante de saúde fora deste módulo (acc 3).
 *
 * Filosofia do default: SEGURAR é não-destrutivo (a fila retém, nunca dropa — o
 * humano resolve). Então erramos para segurar cedo no block rate. Já o response
 * rate é um PROXY (inbound/outbound na janela — ver health/circuit.ts) que precisa
 * de tuning com dado real antes de auto-segurar: por isso o piso nasce em 0
 * (desligado), opt-in por número. Block rate é o circuito ativo por default.
 */
export interface HealthKnobs {
  /** Janela móvel (ms) sobre a qual block/response rate são computados. */
  windowMs: number;
  /** block rate (fração de outbound vetado por is_blocked) >= isto → hold. */
  blockRateThreshold: number;
  /** Mínimo de tentativas de outbound na janela antes do block rate poder disparar. */
  blockRateMinSends: number;
  /** response rate (leads que responderam / leads a quem enviamos) < isto → hold. 0 = desligado. */
  responseRateFloor: number;
  /** Mínimo de leads contatados na janela antes do response rate poder disparar. */
  responseRateMinSends: number;
  /** Tempo mínimo em hold antes da retomada AUTOMÁTICA (com métricas recuperadas). */
  cooldownMs: number;
  // ── Freio preventivo (28/dez/2026, ordem do dono) ─────────────────────────
  // Sinais de RISCO antes do ban, medidos na MESMA janela (`windowMs`) sobre
  // `messages`/`event_log` do número. Qualquer um arma o MESMO hold de saúde
  // (reason próprio), que pausa só o PROATIVO: responder quem escreveu segue
  // saindo. A decisão pura mora em `freio-preventivo.ts`.
  /** Idade mínima (ms) de um envio para o ack0 contar: ack0 fresco é só espera. */
  ackMatureMs: number;
  /** Mínimo de envios maduros na janela para o sinal de ack0 poder disparar. */
  ackMinSends: number;
  /** Mínimo de envios maduros sem entrega (ack<=0) para disparar. */
  ackMinUndelivered: number;
  /** Fração mínima de maduros sem entrega para disparar. */
  ackUndeliveredRate: number;
  /** Mínimo de tentativas na janela para o sinal de erro de envio disparar. */
  sendErrorMinSends: number;
  /** Mínimo de erros de envio (failed ou ack<0) para disparar. */
  sendErrorMinErrors: number;
  /** Fração mínima de erros sobre as tentativas para disparar. */
  sendErrorRate: number;
  /** Saídas de WORKING em 24h que marcam a sessão como instável. */
  sessionExits24h: number;
  /** Saídas de WORKING na janela (6h) que marcam a sessão como instável. */
  sessionExitsWindow: number;
  /** Proativos em 1h que marcam rajada (a fila espaçada faz ~4-5/h). */
  proactiveBurstPerHour: number;
  /** Idade (dias) abaixo da qual o número é "novo" para o sinal de volume. */
  newNumberAgeDays: number;
  /** Envios totais em 24h que, num número novo, disparam o freio. */
  newNumberDailySends: number;
  /** Janela da retomada gradual depois que o hold preventivo sai (ms). */
  resumeWindowMs: number;
  /** Teto de conversas proativas novas dentro da janela de retomada. */
  resumeProactiveCap: number;
  /** Espaçamento mínimo entre conversas proativas novas na retomada (ms). */
  resumeSpacingMs: number;
  /** Conversas distintas sem entrega para o ack0 contar (bolha não infla). */
  ackMinConversations: number;
  /** Quedas abruptas (WORKING→FAILED/SCAN_QR) em 24h que já são instabilidade. */
  abruptExits24h: number;
  /** Transições de status em 24h que marcam flapping de restart (sinal mole). */
  transitions24hFlapping: number;
  /** Conversas proativas distintas em 24h acima disto = teto estourado (mole). */
  proactiveConversationsCeiling24h: number;
  /** Throttle abaixo disto num número jovem é ritmo de trial perigoso (mole). */
  trialThrottleMaxMs: number;
  /** Idade (dias) abaixo da qual o throttle curto conta como sinal mole. */
  trialAgeDays: number;
  /** Sinais moles somados que desaceleram o proativo (camada antes da pausa). */
  softSignalsToSlow: number;
}

/**
 * Reasons do freio preventivo — o vocabulário fechado que a fila, o watchdog e
 * a porta de envio leem para saber que este hold pausa SÓ o proativo (como o
 * `go_live`), nunca a resposta a quem escreveu. `block_rate`/`response_rate`
 * seguem retendo tudo, como sempre.
 */
export const FREIO_PREVENTIVO_REASONS = [
  'numero_duplicado',
  'ack_sem_entrega',
  'erro_envio',
  'sessao_instavel',
  'rajada_proativa',
  'numero_novo_volume',
  'risco_combinado',
] as const;

export type FreioPreventivoReason = (typeof FREIO_PREVENTIVO_REASONS)[number];

export function ehFreioPreventivo(reason: string | null | undefined): reason is FreioPreventivoReason {
  return reason != null && (FREIO_PREVENTIVO_REASONS as readonly string[]).includes(reason);
}

export const HEALTH_DEFAULTS: HealthKnobs = {
  // 6h: pega uma degradação de entregabilidade no mesmo dia sem reagir a ruído de
  // minutos. O operador aperta/afrouxa por número em channel_knobs.health_knobs.
  windowMs: 21_600_000,
  // 10% de outbound vetado por bloqueio já é forte sinal de queima do número; com
  // >= 10 tentativas na janela para não alarmar em amostra rasa (2 vetos em 3 = 66%).
  blockRateThreshold: 0.1,
  blockRateMinSends: 10,
  // Proxy off por default (opt-in por número): só segura por response rate quando o
  // operador sobe o piso; até lá o response rate é só observado, nunca auto-segura.
  responseRateFloor: 0,
  responseRateMinSends: 20,
  // 1h em hold antes de a retomada automática ficar elegível (e só se recuperado);
  // a retomada manual (resolver o inbox_item) não espera o cool-down.
  cooldownMs: 3_600_000,
  // Freio preventivo — calibrado em dry-run sobre a instalação real em
  // 28/dez/2026 (15 sessões do canal por QR): só dispararia no número com 4 ack0 em 38
  // envios maduros/6h e no número de 0,4 dia que mandou 43 em 24h e caiu
  // FAILED no mesmo dia. A central (106 envios/6h, 0 ack0) fica limpa.
  ackMatureMs: 1_800_000, // 30min: ack0 mais novo que isso ainda pode entregar
  ackMinSends: 20,
  ackMinUndelivered: 3,
  ackUndeliveredRate: 0.1,
  sendErrorMinSends: 10,
  sendErrorMinErrors: 3,
  sendErrorRate: 0.1,
  sessionExits24h: 3,
  sessionExitsWindow: 2,
  proactiveBurstPerHour: 8,
  newNumberAgeDays: 2,
  newNumberDailySends: 40,
  // Retomada gradual: 6h com teto menor e espaçamento maior que o normal —
  // nunca a rajada de recuperação que o WhatsApp lê como blast.
  resumeWindowMs: 21_600_000,
  resumeProactiveCap: 5,
  resumeSpacingMs: 1_800_000, // 30min entre conversas proativas novas
  // Camadas (auditoria 28/dez/2026): duplicidade de número é pausa dura;
  // sinal mole sozinho só observa, dois juntos desaceleram (teto/espaçamento
  // da retomada) antes de precisar pausar. Central com teto estourado
  // (26>20) + 2 quedas no dia cai na desaceleração, não no silêncio.
  ackMinConversations: 2,
  abruptExits24h: 2,
  transitions24hFlapping: 6,
  proactiveConversationsCeiling24h: 20,
  trialThrottleMaxMs: 60_000,
  trialAgeDays: 15,
  softSignalsToSlow: 2,
};
