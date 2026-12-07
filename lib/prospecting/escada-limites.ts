/**
 * ESCADA DE LIMITES DE ENVIO — regras puras (peça 8).
 *
 * Desenho: `~/workspace/work/deskcomm/escada-limites/DESENHO.md` (peça 7).
 * Decisões do dono, 06/dez/2026 (§8 do desenho):
 *   1. limiares aceitos — falha < 5% sobe, > 20%/dia desce, 2+ STOPs/dia desce;
 *   2. tenant 2 MANTÉM 30/dia (direito adquirido);
 *   3. passo 4 = 50/dia (teto operacional; acima disso é decisão explícita por tenant);
 *   4. subida AUTOMÁTICA com registro + trava manual;
 *   5. novos tenants começam no passo 0 (5/dia);
 *   6. follow-up CONTA no teto (tudo que o número inicia conta);
 *   7. divergência 12×13: vale 13 (a regra como foi passada).
 *
 * A escada é POR NÚMERO / POR TENANT: cada tenant tem seu número e seu passo;
 * nenhum tenant vê nem consome a cota do outro (isolamento por tenant, 02/dez).
 *
 * O que conta no teto: primeira abordagem + follow-up (tudo que o número
 * inicia). NÃO conta: resposta a quem escreveu, nem tentativa que falhou
 * antes de sair. Domingo não conta para subir nem para descer. Dia em que a
 * fila ficou parada por bug ou o LLM ficou fora do ar é DESCARTADO — nem
 * saudável, nem ruim.
 *
 * Este módulo é PURO (sem banco, sem data de hoje escondida): quem mede é
 * `escada-avaliacao.ts`. Teste ao lado, `escada-limites.test.ts`.
 */

/** Passo da escada: 0 = estreante, 4 = sem teto de warm-up (vale o teto operacional). */
export type PassoDaEscada = 0 | 1 | 2 | 3 | 4;

export interface DegrauDaEscada {
  passo: PassoDaEscada;
  /** Teto do passo: abordagens + follow-ups por dia. */
  teto: number;
  /** Idade mínima do número (dias desde `number_activated_at`) para estar neste passo. */
  idadeMinimaDias: number;
  /** Dias de envio saudáveis neste passo para subir ao próximo. */
  diasSaudaveisMinimos: number;
}

/**
 * Os degraus seguem as faixas de idade que a casa já usa (0–3, 4–7, 8–14,
 * 15–30, 31+) e a regra 5/13/25/50 (teto frio = teto da casa ÷ 4, com 13 —
 * não 12 — no degrau de 50, decisão §8.7).
 */
export const DEGRAUS_DA_ESCADA: readonly DegrauDaEscada[] = [
  { passo: 0, teto: 5, idadeMinimaDias: 0, diasSaudaveisMinimos: 4 },
  { passo: 1, teto: 13, idadeMinimaDias: 4, diasSaudaveisMinimos: 4 },
  { passo: 2, teto: 25, idadeMinimaDias: 8, diasSaudaveisMinimos: 7 },
  { passo: 3, teto: 50, idadeMinimaDias: 15, diasSaudaveisMinimos: 16 },
  // Passo 4 não é "volume infinito": quem limita passa a ser o teto
  // operacional de 50/dia. Acima disso, só decisão explícita do dono por
  // tenant (passo fixado com teto manual) — e o throttle de 720 s já é o
  // gargalo em 50/dia (DESENHO.md §3.2).
  { passo: 4, teto: 50, idadeMinimaDias: 31, diasSaudaveisMinimos: 0 },
];

export function degrauDaEscada(passo: number): DegrauDaEscada {
  const degrau = DEGRAUS_DA_ESCADA.find((d) => d.passo === passo);
  if (!degrau) throw new Error(`passo da escada inválido: ${passo}`);
  return degrau;
}

/**
 * Teto efetivo do passo: o degrau da tabela, ou o direito adquirido quando
 * ele é maior. Tenant 2 entra no passo 2 com 30; 77 e 82 entram no passo 0
 * com 10 — ninguém desce por causa da escada no dia da adoção (DESENHO.md
 * §6). Quando o degrau alcança o direito adquirido, o direito deixa de
 * fazer diferença (30 some no passo 3, 10 some no passo 1).
 */
export function tetoEfetivoDoPasso(passo: number, tetoDireitoAdquirido?: number | null): number {
  const teto = degrauDaEscada(passo).teto;
  if (typeof tetoDireitoAdquirido === "number" && tetoDireitoAdquirido > teto) {
    return tetoDireitoAdquirido;
  }
  return teto;
}

/**
 * Limiares da escada — os da decisão §8.1. Nenhum deles existia no código
 * antes deste módulo; são os valores aprovados pelo dono, não medições.
 */
export const LIMIARES_DA_ESCADA = {
  /** Falha de entrega abaixo disto no período, para subir. */
  falhaMaximaParaSubir: 0.05,
  /** Falha de entrega acima disto num dia, para descer 1 passo. */
  falhaParaDescer: 0.2,
  /** STOPs num dia para descer 1 passo. */
  stopsParaDescerPorDia: 2,
  /** STOPs numa semana (7 dias) para descer 1 passo. */
  stopsParaDescerPorSemana: 3,
  /** STOPs por dia tolerados no período, para subir. */
  stopsMaximosParaSubirPorDia: 1,
  /** Menos tentativas que isto num dia não disparam nada (1 falha em 2 tentativas é 50% e não diz nada). */
  tentativasMinimasParaMedirDia: 5,
  /** Dias de envio com a subida travada depois de 1 descida. */
  diasDeTravaAposDescida: 7,
  /** Dias de envio com a subida travada depois de 2 descidas em 30 dias (que voltam ao passo 0). */
  diasDeTravaAposDuasDescidas: 30,
  /** A taxa de resposta do passo atual não pode cair mais que isto em relação ao passo anterior. */
  quedaMaximaDeResposta: 0.5,
  /** Fração dos dias medidos do passo em que o teto precisa ter sido atingido (ou backlog) para haver demanda. */
  fracaoDeDiasNoTetoParaDemanda: 0.5,
} as const;

// ---------------------------------------------------------------------------
// Datas em America/Sao_Paulo (a janela de envio é 08–19h seg–sáb nesse fuso)
// ---------------------------------------------------------------------------

/** `YYYY-MM-DD` de `agora` em America/Sao_Paulo. */
export function dataDeSaoPaulo(agora: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(agora);
}

/** Dia da semana de `YYYY-MM-DD` (0 = domingo .. 6 = sábado). */
export function diaDaSemana(dataISO: string): number {
  return new Date(`${dataISO}T12:00:00Z`).getUTCDay();
}

/** `YYYY-MM-DD` somado de `dias` (negativo volta). */
export function somarDias(dataISO: string, dias: number): string {
  const d = new Date(`${dataISO}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}

/**
 * Soma N dias DE ENVIO (seg–sáb): domingo não conta, porque não há envio no
 * domingo. É assim que a trava de subida (7 ou 30 dias) é contada.
 */
export function somarDiasDeEnvio(dataISO: string, dias: number): string {
  let atual = dataISO;
  let faltam = dias;
  while (faltam > 0) {
    atual = somarDias(atual, 1);
    if (diaDaSemana(atual) !== 0) faltam--;
  }
  return atual;
}

// ---------------------------------------------------------------------------
// Saúde de um dia
// ---------------------------------------------------------------------------

/** O que a escada mede de um dia de envio de um tenant. */
export interface SaudeDoDia {
  /** `YYYY-MM-DD` em America/Sao_Paulo. */
  dia: string;
  /** Itens `sent` no dia (abordagem + follow-up — os dois contam no teto). */
  enviados: number;
  /** Falhas DE ENTREGA no dia (canal confirmou a falha; ver `falha_de_entrega`). */
  falhasEntrega: number;
  /** STOPs no dia (contatos bloqueados com `stop_keyword`). */
  stops: number;
  /** Respostas recebidas no dia (conversas com `last_inbound_at` no dia). */
  respostas: number;
  /** O teto do dia foi atingido (`enviados >= teto`). */
  tetoAtingido: boolean;
  /** A sessão caiu nesse dia (problema do canal, não do número). */
  sessaoCaiu: boolean;
  /** O dia não pôde ser medido (fila parada, LLM fora — ver §4.3). */
  semMedicao: boolean;
  motivoSemMedicao?: string;
}

/** Tentativas do dia: o que saiu + o que o canal recusou. */
export function tentativasDoDia(saude: SaudeDoDia): number {
  return saude.enviados + saude.falhasEntrega;
}

/**
 * Taxa de falha do dia — `null` quando não há volume mínimo para medir
 * (menos de 5 tentativas não disparam nada).
 */
export function taxaFalhaDoDia(saude: SaudeDoDia): number | null {
  const tentativas = tentativasDoDia(saude);
  if (tentativas < LIMIARES_DA_ESCADA.tentativasMinimasParaMedirDia) return null;
  return saude.falhasEntrega / tentativas;
}

export type ClassificacaoDoDia = "saudavel" | "neutro" | "ruim" | "descartado";

/**
 * Classifica um dia de envio:
 * - `ruim`: dispara descida (falha > 20% com volume mínimo, ou 2+ STOPs).
 *   O gatilho vale mesmo sem envio no dia: STOP é resposta a envio anterior.
 * - `descartado`: não conta como saudável nem como ruim (sem envio, sessão
 *   caída, ou dia sem medição) — o contador de dias saudáveis não mexe.
 * - `neutro`: a checagem reprovou mas não é gatilho de descida (falha entre
 *   5% e 20%) — o contador de dias saudáveis ZERA, sem descer.
 * - `saudavel`: conta 1 dia saudável.
 */
export function classificarDia(saude: SaudeDoDia): ClassificacaoDoDia {
  if (saude.stops >= LIMIARES_DA_ESCADA.stopsParaDescerPorDia) return "ruim";
  const taxa = taxaFalhaDoDia(saude);
  if (taxa !== null && taxa > LIMIARES_DA_ESCADA.falhaParaDescer) return "ruim";
  if (saude.semMedicao) return "descartado";
  if (saude.sessaoCaiu) return "descartado";
  if (saude.enviados === 0 && saude.falhasEntrega === 0) return "descartado";
  if (taxa !== null && taxa >= LIMIARES_DA_ESCADA.falhaMaximaParaSubir) return "neutro";
  if (saude.stops > LIMIARES_DA_ESCADA.stopsMaximosParaSubirPorDia) return "neutro";
  return "saudavel";
}

// ---------------------------------------------------------------------------
// Subida
// ---------------------------------------------------------------------------

export interface EstadoParaSubida {
  passo: PassoDaEscada;
  diasSaudaveis: number;
  /** Dias medidos neste passo (descartados não entram). */
  diasMedidos: number;
  /** Dias medidos neste passo em que o teto foi atingido. */
  diasNoTeto: number;
  /** Idade do número em dias (`null` = sem `number_activated_at` → idade 0, o mais conservador). */
  idadeDias: number | null;
  /** `YYYY-MM-DD` até quando a subida está travada (`null` = sem trava). */
  travaSubidaAte: string | null;
  travadoManual: boolean;
  /** Taxa de resposta (respostas/enviados) neste passo; `null` = sem envio para medir. */
  taxaRespostaPassoAtual: number | null;
  /** Taxa de resposta do passo anterior; `null` = sem histórico (não reprova). */
  taxaRespostaPassoAnterior: number | null;
  /** Há itens pendentes na fila do tenant. */
  backlog: boolean;
  enviadosNoPasso: number;
}

/**
 * A subida é automática só se TODAS as checagens passarem (DESENHO.md §4).
 * Devolve o porquê, para o registro — "não pode subir" sem motivo é o
 * defeito que este módulo não comete.
 */
export function avaliarSubida(estado: EstadoParaSubida, hoje: string): { pode: boolean; motivos: string[] } {
  const motivos: string[] = [];
  if (estado.travadoManual) motivos.push("passo_fixado_manualmente");
  if (estado.passo >= 4) {
    motivos.push("passo_maximo");
    return { pode: false, motivos };
  }
  if (estado.travaSubidaAte && hoje <= estado.travaSubidaAte) {
    motivos.push(`subida_travada_ate_${estado.travaSubidaAte}`);
  }
  const proximo = DEGRAUS_DA_ESCADA[estado.passo + 1];
  const idade = estado.idadeDias ?? 0;
  if (proximo && idade < proximo.idadeMinimaDias) {
    motivos.push(`idade_${idade}_menor_que_${proximo.idadeMinimaDias}_dias`);
  }
  const atual = degrauDaEscada(estado.passo);
  if (estado.diasSaudaveis < atual.diasSaudaveisMinimos) {
    motivos.push(
      `dias_saudaveis_${estado.diasSaudaveis}_menor_que_${atual.diasSaudaveisMinimos}`,
    );
  }
  if (
    estado.taxaRespostaPassoAtual !== null &&
    estado.taxaRespostaPassoAnterior !== null &&
    estado.taxaRespostaPassoAtual <
      estado.taxaRespostaPassoAnterior * (1 - LIMIARES_DA_ESCADA.quedaMaximaDeResposta)
  ) {
    motivos.push("resposta_caiu_mais_da_metade");
  }
  // Demanda (§4, checagem 5): subir o teto de quem nem usa o teto atual só
  // aumenta o risco no dia em que a fila encher. Vale o teto atingido em
  // metade dos dias medidos do passo, ou fila represada com envio no passo.
  const demanda =
    (estado.diasMedidos > 0 &&
      estado.diasNoTeto / estado.diasMedidos >=
        LIMIARES_DA_ESCADA.fracaoDeDiasNoTetoParaDemanda) ||
    (estado.backlog && estado.enviadosNoPasso > 0);
  if (!demanda) motivos.push("sem_demanda");
  return { pode: motivos.length === 0, motivos };
}

// ---------------------------------------------------------------------------
// Descida
// ---------------------------------------------------------------------------

export interface SinalDeDescida {
  taxaFalhaHoje: number | null;
  stopsHoje: number;
  stopsNaSemana: number;
  /** Sessão banida/restrita: FAILED, ou STOPPED/SCAN_QR_CODE há mais de 30 min. */
  sessaoRestrita: boolean;
  /** Descidas nos últimos 30 dias (a 2ª volta ao passo 0 com trava de 30 dias). */
  descidasUltimos30Dias: number;
}

/**
 * A descida é imediata (no mesmo dia, sem esperar fechar o período) e não
 * depende de aprovação: o custo de esperar é o número (DESENHO.md §5).
 * `paraPassoZero` é verdadeiro para sessão restrita e para a 2ª descida em
 * 30 dias — nos dois casos a volta é ao passo 0, com trava longa.
 */
export function avaliarDescida(sinal: SinalDeDescida): {
  descer: boolean;
  paraPassoZero: boolean;
  motivo: string | null;
} {
  let motivo: string | null = null;
  if (sinal.sessaoRestrita) motivo = "sessao_restrita";
  else if (sinal.stopsHoje >= LIMIARES_DA_ESCADA.stopsParaDescerPorDia) motivo = "stops_2_mais_no_dia";
  else if (sinal.stopsNaSemana >= LIMIARES_DA_ESCADA.stopsParaDescerPorSemana)
    motivo = "stops_3_mais_na_semana";
  else if (sinal.taxaFalhaHoje !== null && sinal.taxaFalhaHoje > LIMIARES_DA_ESCADA.falhaParaDescer)
    motivo = "falha_entrega_maior_20_porcento";
  if (motivo === null) return { descer: false, paraPassoZero: false, motivo: null };
  return {
    descer: true,
    paraPassoZero: sinal.sessaoRestrita || sinal.descidasUltimos30Dias >= 1,
    motivo,
  };
}
