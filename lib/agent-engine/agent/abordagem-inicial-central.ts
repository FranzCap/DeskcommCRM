/**
 * ABORDAGEM INICIAL CENTRAL — as travas de um turno que é a PRIMEIRA fala.
 *
 * ## O defeito que este arquivo fecha
 *
 * A central de boas-vindas enfileira um `followup_turn` legado com o estado
 * real do cadastro no `context_snapshot` do payload (confirmar e-mail,
 * completar perfil, conectar o WhatsApp por QR, o link certo). O bloco de
 * abertura só entregava `reason`/`promise` ao modelo: sem o estado, ele
 * escreveu bolhas genéricas e repetidas — seis seguidas para o mesmo contato —
 * e inventou um link. Três travas faltavam, e nenhuma é instrução de prompt:
 *
 *  1. o `context_snapshot` ENTRA no bloco de abertura como estado real, com a
 *     ordem de usar só ele e só o link que estiver nele;
 *  2. o turno roda com teto FÍSICO de 1 mensagem (o `maxSendsPerTurn` do
 *     turno, que já conta bolha e foto uma a uma) — sem mexer no teto global
 *     dos outros agentes;
 *  3. sem retorno em minutos sem resposta: `schedule_followup` (nativa e do
 *     catálogo) sai do turno, e a trava atravessa para o Operador, que roda
 *     depois e poderia agendar pela porta dos fundos.
 *
 * E a pausa: com `boas_vindas_pausada` no metadata do canal, a abordagem
 * inicial é CONSUMIDA sem enviar e sem erro — retry aqui só repetiria o
 * descarte e acabaria em `dead` com alerta crítico. O suporte inbound é outro
 * job e não passa por esta régua: quem escreveu para a central continua sendo
 * atendido.
 *
 * Tudo aqui é puro e genérico: quem marca o payload é quem enfileira
 * (`central_92` / `boas_vindas_inicial`), nenhum tenant ou número é conhecido
 * deste arquivo.
 */

/** O recorte do payload que esta régua lê — o resto do payload não importa aqui. */
export interface PayloadDeAbordagem {
  central_92?: unknown;
  boas_vindas_inicial?: unknown;
  purpose?: unknown;
  fixed_body?: unknown;
}

/** `true` booleano ou o texto `'true'` — jsonb escrito à mão chega nas duas formas. */
function ligado(valor: unknown): boolean {
  return valor === true || valor === 'true';
}

/**
 * Este payload é a abordagem inicial da central? Uma das duas marcas basta:
 * `central_92` (a origem) ou `boas_vindas_inicial` (o papel do turno).
 */
export function ehAbordagemInicialCentral(payload: PayloadDeAbordagem): boolean {
  return ligado(payload.central_92) || ligado(payload.boas_vindas_inicial);
}

/**
 * A pausa do canal consome este turno? Só a abordagem inicial, e só quando ela
 * ia FALAR: `classify`/`plan_timing` de fluxo não enviam nada e seguem o
 * caminho deles — consumir um deles quebraria o fluxo sem proteger ninguém.
 */
export function deveConsumirPorPausaDeBoasVindas(
  payload: PayloadDeAbordagem,
  boasVindasPausadaNoCanal: unknown,
): boolean {
  if (!ehAbordagemInicialCentral(payload)) return false;
  if (!ligado(boasVindasPausadaNoCanal)) return false;
  return payload.purpose === undefined || payload.purpose === 'send_message';
}

/** Teto do texto do estado que entra no prompt — estado é resumo, não dossiê. */
const MAX_CHARS_DO_ESTADO = 8_000;

/**
 * O `context_snapshot` em texto para o bloco de abertura. String vai como veio;
 * objeto/lista (quem enfileira de fora nem sempre manda string) vira JSON —
 * recusar o payload por formato derrubaria o turno inteiro por um detalhe de
 * serialização, e o estado continuaria fora do prompt. Vazio vira `null`:
 * silêncio do payload é silêncio no prompt, nunca estado inventado.
 */
export function textoDoContextSnapshot(valor: unknown): string | null {
  if (valor === null || valor === undefined) return null;
  const texto =
    typeof valor === 'string'
      ? valor.trim()
      : (() => {
          try {
            return JSON.stringify(valor);
          } catch {
            return null;
          }
        })();
  if (texto === null || texto === '' || texto === '{}' || texto === '[]') return null;
  return texto.length > MAX_CHARS_DO_ESTADO ? texto.slice(0, MAX_CHARS_DO_ESTADO) : texto;
}

/**
 * As linhas do estado real no bloco de abertura. A instrução vem JUNTO do dado,
 * no mesmo bloco: estado solto no prompt compete com o histórico e com o
 * playbook, e foi assim que o link inventado ganhou do link certo.
 */
export function linhasDoEstadoReal(contextSnapshot: unknown): string[] {
  const estado = textoDoContextSnapshot(contextSnapshot);
  if (estado === null) return [];
  return [
    `Estado real registrado para este contato: ${estado}`,
    'Use SOMENTE esse estado para decidir o próximo passo desta mensagem. ' +
      'Se houver um link nesse estado, use exatamente esse link, sem trocar, encurtar ou completar. ' +
      'Se não houver link nesse estado, NÃO invente link nenhum.',
  ];
}

/**
 * O teto de envios DESTE turno. O teto do turno só APERTA o knob da
 * instalação, nunca afrouxa: abordagem inicial roda com 1 mesmo com o global
 * em 3, e um chamador que peça 5 continua com o global. Override inválido
 * (0, NaN, ausente) é ausência — vale o knob, como sempre valeu.
 */
export function tetoDeEnviosDoTurno(
  knobDaInstalacao: number,
  tetoDoTurno: number | undefined,
): number {
  if (tetoDoTurno === undefined || !Number.isFinite(tetoDoTurno) || tetoDoTurno < 1) {
    return knobDaInstalacao;
  }
  return Math.min(knobDaInstalacao, Math.floor(tetoDoTurno));
}

/**
 * O desempate do número compartilhado barra este turno? Na abordagem inicial
 * NÃO: quem enfileirou foi a central, de forma explícita e com trava por
 * cadastro/telefone — a pessoa acabou de criar conta e a boas-vindas é dela,
 * mesmo que ela também esteja no banco da outra organização do mesmo número.
 * O desempate continua valendo para o inbound (quem responde a mensagem que
 * chegou), que é onde duas respostas à mesma mensagem nasceriam. Provado no
 * teste de 15/12/2026: sem esta exceção, o job da abordagem inicial era
 * consumido com `numero_compartilhado_outra_org` e nenhuma mensagem saía.
 */
export function desempateBarraEsteTurno(
  motivo: string,
  abordagemInicialCentral: boolean | undefined,
): boolean {
  if (motivo !== 'numero_compartilhado_outra_org') return true;
  return abordagemInicialCentral !== true;
}

/**
 * A mensagem pronta da abordagem inicial, quando quem enfileirou já a
 * escreveu (`fixed_body`): o envio é DETERMINÍSTICO, sem modelo. Quem
 * enfileira conhece o estado real do cadastro e já montou a bolha curta com
 * o link certo — passar isso por um LLM só acrescenta os defeitos medidos:
 * reescrever genérico, inventar link e, em 15/12/2026, nem enviar (o combo
 * do modelo recusou o turno com 13 ferramentas e o job ficou em retry com
 * 0 envios). Sem `fixed_body`, `null`: o turno segue pelo agente, como
 * sempre foi. Só a abordagem inicial marcada tem este caminho — `fixed_body`
 * de fluxo continua no ramo do fluxo, intocado.
 */
export function mensagemFixaDaAbordagemInicial(payload: PayloadDeAbordagem): string | null {
  if (!ehAbordagemInicialCentral(payload)) return null;
  if (payload.purpose !== undefined && payload.purpose !== 'send_message') return null;
  const texto = typeof payload.fixed_body === 'string' ? payload.fixed_body.trim() : '';
  return texto === '' ? null : texto;
}

/** A instrução que acompanha as travas físicas na abertura do turno central. */
export const INSTRUCAO_DA_ABORDAGEM_INICIAL =
  'Abordagem inicial: envie UMA única mensagem curta neste turno e encerre. ' +
  'Não agende retorno nem follow-up agora — sem resposta, nenhum retorno em minutos sai deste turno.';
