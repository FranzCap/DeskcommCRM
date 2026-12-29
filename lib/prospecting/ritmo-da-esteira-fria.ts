import type { PacingKnobs } from "@/lib/agent-engine/pacing/defaults";

/**
 * TETO ÚNICO DE ABORDAGENS NOVAS POR TELEFONE/DIA (dono, 28/dez/2026).
 *
 * Uma verdade só, calculada no envio — ninguém reescreve `daily_limit`
 * por dia (vigia), ninguém aplica escala de aquecimento por cima
 * (warmup/4) e o teto total do canal não entra aqui (ele conta TODO
 * outbound no pacing ledger, outra régua). Entradas, e só elas:
 *
 * 1. `daily_limit` da campanha = TETO que o dono/painel/sync pôs
 *    (intenção, 1–15; padrão 15). Valor menor posto na mão continua
 *    teto: a faixa nunca levanta ele.
 * 2. Idade do PAREAMENTO atual do número (`channel_knobs.
 *    number_activated_at`, que o vigia grava ao observar reconexão/
 *    troca de número; sem ela, a criação da sessão). Freio de
 *    pareamento (dono, 28/dez): 0–24h 2–3, 24–48h 5–6, 48–72h 8–10,
 *    72h+ 11–15 abordagens novas/dia. Pareamento novo NÃO volta ao
 *    canário de 1 e número estável NÃO desaba para 5.
 *
 * Dentro da faixa o limite VARIA por (telefone, dia America/Sao_Paulo),
 * determinístico: todo worker calcula o mesmo número no mesmo dia sem
 * gravar sorteio, telefones diferentes caem em fases diferentes e dias
 * consecutivos nunca repetem (faixa estável segue 11,14,12,15,13).
 * Follow-up NÃO consome nem é bloqueado por este teto (quem chama só
 * consulta para `abordagem_inicial`).
 */

/** Teto duro de abordagens NOVAS por telefone/dia (dono, 23/dez/2026). */
export const TETO_ABORDAGENS_NOVAS_DIA = 15;

/** Faixas do freio de pareamento, da mais nova para a estável. */
const FAIXAS = [
  { ateHoras: 24, valores: [2, 3] },
  { ateHoras: 48, valores: [5, 6] },
  { ateHoras: 72, valores: [8, 10, 9] },
  { ateHoras: Number.POSITIVE_INFINITY, valores: [11, 14, 12, 15, 13] },
] as const;

function hashDaChave(chave: string): number {
  let hash = 0;
  for (const ch of chave) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return hash;
}

/**
 * O limite da faixa de pareamento para este telefone neste dia.
 * `idadePareamentoHoras = null` (sem data conhecida) = faixa estável:
 * quem não tem pareamento registrado não é punido como número novo —
 * o vigia grava a data de todo número FraLib que conecta, e sessão
 * nova tem `created_at` para o chamador usar como pareamento.
 */
export function limiteDaFaixaDePareamento(input: {
  idadePareamentoHoras: number | null;
  chaveNumero: string;
  /** Data local America/Sao_Paulo, AAAA-MM-DD. */
  dataISO: string;
}): number {
  const idade = input.idadePareamentoHoras;
  const faixa =
    idade === null || !Number.isFinite(idade)
      ? FAIXAS[FAIXAS.length - 1]!
      : (FAIXAS.find((f) => idade < f.ateHoras) ?? FAIXAS[FAIXAS.length - 1]!);
  const dia = Math.floor(Date.parse(`${input.dataISO}T12:00:00Z`) / 86_400_000);
  const indice = (dia + hashDaChave(input.chaveNumero)) % faixa.valores.length;
  return faixa.valores[indice] ?? faixa.valores[0]!;
}

/**
 * Limite efetivo de abordagens novas do dia para este telefone:
 * o MENOR entre o teto do dono (`daily_limit`, cortado em 15) e a
 * faixa de pareamento do dia. É a ÚNICA conta de teto da esteira
 * fria — fila B2B e caminho clássico chamam esta função.
 */
export function limiteDiarioEfetivoDaFila(input: {
  dailyLimitCampanha: number;
  idadePareamentoHoras: number | null;
  chaveNumero: string;
  dataISO: string;
}): number {
  const tetoDoDono = Math.max(
    1,
    Math.min(TETO_ABORDAGENS_NOVAS_DIA, Math.floor(input.dailyLimitCampanha) || 1),
  );
  return Math.min(
    tetoDoDono,
    limiteDaFaixaDePareamento({
      idadePareamentoHoras: input.idadePareamentoHoras,
      chaveNumero: input.chaveNumero,
      dataISO: input.dataISO,
    }),
  );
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
