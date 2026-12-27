import type { PacingKnobs } from "@/lib/agent-engine/pacing/defaults";
import { warmupCapFor } from "@/lib/agent-engine/pacing/engine";

/**
 * O RITMO DA ESTEIRA FRIA É MAIS LENTO QUE O DA ESTEIRA DE RESPOSTA.
 *
 * ## Por que os degraus da casa não servem aqui
 *
 * `PACING_DEFAULTS.warmupDailyCaps` começa em **20 mensagens no primeiro dia**.
 * Esse degrau foi calibrado para a esteira de RESPOSTA — alguém escreveu, o
 * agente responde. Ali, 20 conversas no dia 1 é uso normal e o canal lê como
 * tal: há mensagem de entrada para cada saída.
 *
 * Na esteira fria não há entrada nenhuma. Vinte PRIMEIRAS abordagens saindo de
 * um número recém-conectado, todas para quem nunca falou com a empresa, é o
 * retrato exato do que a plataforma pune — e o número que morre é o do cliente
 * que instalou o produto, não o nosso.
 *
 * ## De onde sai o número, para não ser chute
 *
 * A doutrina do repo (`CLAUDE.md`, a seção do transporte de mensagem) já fixa
 * a proporção entre as duas esteiras no eixo do tempo: **resposta 1 msg/1,2s, campanha 1 msg/5s** — a
 * campanha é ~4× mais lenta. Este módulo aplica a MESMA proporção ao eixo do
 * volume diário, em vez de inventar uma tabela nova: o teto frio é o teto da
 * casa dividido por 4.
 *
 * Com os padrões de hoje, isso dá 5 / 13 / 25 / 50 / sem teto, contra
 * 20 / 50 / 100 / 200 / sem teto. E derivar em vez de copiar tem uma
 * consequência que importa: quem ajustar os degraus da instalação (eles são
 * knobs por canal) ajusta os dois juntos, sem descobrir meses depois que existia
 * uma segunda tabela escondida aqui.
 *
 * ## O último degrau continua sem teto
 *
 * `cap: null` significa "warm-up terminou". Manter `null` é deliberado: passado
 * o período, quem limita é o `daily_limit` da campanha e o `daily_message_limit`
 * do canal, que são escolha de quem opera. Inventar um teto eterno aqui seria
 * este módulo decidindo pela instalação.
 */

/** A proporção entre as duas esteiras, fixada na doutrina pelo eixo do tempo. */
export const FATOR_DA_ESTEIRA_FRIA = 4;

/**
 * Quantas abordagens frias este número pode fazer hoje.
 *
 * `null` = o warm-up terminou e este módulo não impõe teto.
 */
export function tetoDiarioDaEsteiraFria(knobs: PacingKnobs, ageDays: number): number | null {
  // FALHA FECHADO, como o motor da casa declara para o warm-up. Knobs sem
  // degraus (configuração incompleta, leitura que não veio) não pode virar
  // "sem teto" — o sentido do erro aqui é sempre o mais lento, porque o custo
  // do erro oposto é o número do cliente.
  const degraus = knobs.warmupDailyCaps;
  if (!Array.isArray(degraus) || degraus.length === 0) return 1;

  const capDaCasa = warmupCapFor(ageDays, degraus);
  if (capDaCasa === null) return null;
  // Piso de 1: um teto que arredonda para zero PARARIA a esteira em vez de
  // desacelerá-la, e uma campanha que nunca envia é um defeito diferente —
  // silencioso, e que o operador descobre olhando uma tela que não muda.
  return Math.max(1, Math.floor(capDaCasa / FATOR_DA_ESTEIRA_FRIA));
}

/**
 * O intervalo até a próxima abordagem, com variação.
 *
 * O intervalo da campanha era EXATO: `now + interval_minutes`, sempre o mesmo
 * número de milissegundos. Cadência perfeitamente regular é assinatura de robô
 * — é justamente o padrão que a detecção de automação procura, e a doutrina da
 * casa manda `throttle + jitter` em todo envio por isso.
 *
 * O jitter aqui só ATRASA (nunca adianta): adiantar poderia furar o intervalo
 * mínimo que o operador configurou, e o sentido do erro tem de ser sempre o
 * mais lento.
 */
export function proximoEnvioDaEsteiraFria(
  agora: Date,
  intervalMinutes: number,
  knobs: PacingKnobs,
  rng: () => number = Math.random,
): Date {
  const base = intervalMinutes * 60_000;
  const jitter = Math.floor(rng() * (knobs.jitterMaxMs + 1));
  return new Date(agora.getTime() + base + jitter);
}

/**
 * O PISO QUE A ESCALA IMPÕE AO LIMITE DIÁRIO DA FILA (dono, 14/dez/2026).
 *
 * O `daily_limit` da campanha nasce 10 (default do schema) e ninguém sobe na
 * mão tenant por tenant — medido em produção: número com 10 dias de idade,
 * escala permitindo 25 frias/dia, campanha cravada em 10 no total, e o
 * follow-up comendo o teto inteiro. A escala de aquecimento é a régua de
 * quanto o número AGUENTA; o limite efetivo da fila acompanha ela sozinho:
 *
 *   efetivo = min(teto do canal, max(daily_limit da campanha, piso da escala))
 *
 * - `max`: a escala é PISO que sobe com a idade — quem o operador pôs acima
 *   dela na mão (ex.: 30) continua valendo, nunca é rebaixado.
 * - `min` com `daily_message_limit` do canal: o teto de segurança do número
 *   continua sendo teto, a escala não fura ele.
 * - Warm-up terminado (`cap: null`): o piso é o MAIOR degrau finito frio
 *   (50 com os padrões) — sem isso o limite desabaria de volta para o
 *   `daily_limit` cravado no dia 31, que é o defeito original com outra data.
 */
export function pisoDiarioDaEscalaFria(knobs: PacingKnobs, ageDays: number): number {
  const teto = tetoDiarioDaEsteiraFria(knobs, ageDays);
  if (teto !== null) return teto;
  const finitos = (knobs.warmupDailyCaps ?? [])
    .map((d) => d.cap)
    .filter((c): c is number => typeof c === "number" && c > 0);
  if (finitos.length === 0) return 1;
  return Math.max(1, Math.floor(Math.max(...finitos) / FATOR_DA_ESTEIRA_FRIA));
}

/**
 * A IDADE QUE A ESCALA ENXERGA É A DA OPERAÇÃO, NÃO A DO PROVISIONAMENTO.
 *
 * `channel_knobs.number_activated_at` nasce quando o tenant é provisionado,
 * mas o número pode passar dias sem escanear o QR — medido em produção
 * (14/dez/2026): tenant provisionado em 03/dez, primeiro envio da fila em
 * 11/dez; pela data de ativação ele teria 11 dias e piso de 25/dia com
 * idade real de operação de ~3 dias (escala: 5). Quem arrisca é o número
 * do cliente.
 *
 * Régua conservadora, sem migration: a idade conta do MAIS RECENTE entre
 * `number_activated_at` e o primeiro envio da fila naquela sessão
 * (`min(sent_at)` de `prospecting_queue_items`). Sem envio da fila ainda,
 * a operação fria não começou: idade 0, piso mínimo, e quem manda é o
 * `daily_limit` da campanha. Data no futuro (typo/clock skew) clampa em 0,
 * como o motor de pacing já faz.
 */
export function idadeOperacionalDoNumeroDias(input: {
  numberActivatedAt: Date | null;
  primeiroEnvioDaFila: Date | null;
  agora: Date;
}): number {
  if (!input.primeiroEnvioDaFila) return 0;
  const inicio = Math.max(
    input.primeiroEnvioDaFila.getTime(),
    input.numberActivatedAt?.getTime() ?? 0,
  );
  return Math.max(0, Math.floor((input.agora.getTime() - inicio) / 86_400_000));
}

/** Teto duro de abordagens NOVAS por número/dia (dono, 23/dez/2026). */
export const TETO_ABORDAGENS_NOVAS_DIA = 15;

/**
 * O limite do dia VARIA, sobe e desce, nunca repete o dia anterior
 * (dono, 23/dez/2026, depois da remoção dos aparelhos do número
 * compartilhado que saltou de ~1 para 26 abordagens num dia).
 *
 * Determinístico por (número, data): todo worker calcula o mesmo limite
 * no mesmo dia sem precisar gravar sorteio, e números diferentes caem em
 * fases diferentes do padrão. As frações alternam subida e descida; para
 * teto base >= 2, dias consecutivos nunca dão o mesmo limite.
 */
const FRACOES_DO_DIA = [0.6, 0.8, 0.67, 1, 0.73, 0.93, 0.53, 0.87, 0.67, 0.8, 0.6, 1] as const;

export function limiteVariadoDoDia(input: {
  tetoBase: number;
  chaveNumero: string;
  /** Data local America/Sao_Paulo, AAAA-MM-DD. */
  dataISO: string;
}): number {
  const tetoBase = Math.max(1, Math.floor(input.tetoBase));
  if (tetoBase === 1) return 1;
  let hash = 0;
  for (const ch of input.chaveNumero) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const dia = Math.floor(Date.parse(`${input.dataISO}T12:00:00Z`) / 86_400_000);
  const fracao = FRACOES_DO_DIA[(dia + hash) % FRACOES_DO_DIA.length] ?? 0.8;
  return Math.max(1, Math.min(tetoBase, Math.round(tetoBase * fracao)));
}

/**
 * Limite efetivo de abordagens novas do dia: o MENOR entre o teto duro de
 * 15, o `daily_limit` da campanha (valor menor posto na mão é teto, nunca
 * é levantado pela escala), a escala de aquecimento do número e o teto do
 * canal — e esse teto base ainda varia por dia (`limiteVariadoDoDia`).
 */
export function limiteDiarioEfetivoDaFila(input: {
  dailyLimitCampanha: number;
  tetoDoCanal: number | null;
  knobs: PacingKnobs;
  idadeDoNumeroDias: number;
  chaveNumero?: string;
  dataISO?: string;
}): number {
  const escala = pisoDiarioDaEscalaFria(input.knobs, input.idadeDoNumeroDias);
  let tetoBase = Math.min(TETO_ABORDAGENS_NOVAS_DIA, input.dailyLimitCampanha, escala);
  if (input.tetoDoCanal !== null && input.tetoDoCanal > 0) {
    tetoBase = Math.min(tetoBase, Math.floor(input.tetoDoCanal));
  }
  tetoBase = Math.max(1, Math.floor(tetoBase));
  if (!input.chaveNumero || !input.dataISO) return tetoBase;
  return limiteVariadoDoDia({ tetoBase, chaveNumero: input.chaveNumero, dataISO: input.dataISO });
}
