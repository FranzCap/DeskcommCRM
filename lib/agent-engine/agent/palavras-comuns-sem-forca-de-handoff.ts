/**
 * PALAVRAS QUE NUNCA PASSAM A CONVERSA POR KEYWORD (rewire, 03/dez/2026).
 *
 * A detecção por keyword é substring simples — e substring de palavra comum
 * casa em quase toda frase em português. Medido em produção:
 * - "para" passou a conversa da Energy Field para humano para sempre: a
 *   saudação automática dela ("Para agendar uma visita...") casou a keyword;
 * - "pare"/"parar" casam dentro de "aparece", "parece", "preparar",
 *   "disparar" — e o pedido de parar mensagem já é pego em contexto pelo
 *   detector de opt-out (`lib/opt-out/deteccao.ts`), não precisa da keyword;
 * - "chega" casa dentro de "chegou"/"chegada" — e o opt-out ambíguo já soma
 *   "chega" ("me deixa em paz", "chega");
 * - "humano"/"humana" sozinhas casam qualquer menção à palavra — a intenção
 *   segue coberta pelas frases "falar com humano" e "pessoa real";
 * - "cancelar" sozinho saiu da lista de opt-out pela mesma razão (#4579:
 *   casava o menu "confirmar, remarcar ou cancelar?").
 *
 * A lista é aplicada em `palavrasDePassagem` (todo caminho que lê a versão),
 * de novo em `matchesHandoffKeyword` (quem passa a lista crua) e no bloco
 * "CONFIGURACAO DO TENANT" (`montarBlocoConfiguracaoDoTenant`): palavra
 * comum nunca vira handoff por nenhum caminho — nem pela keyword do agente,
 * nem pelo texto do bloco que o admin escreve. O pedido explícito de humano
 * continua valendo — pelas frases específicas e pela detecção determinística
 * (`detectHumanHandoffRequest`).
 *
 * UMA lista, UM lugar: quem acrescentar ou tirar uma palavra muda aqui, e
 * os três consumos mudam juntos. Não duplique a lista em outro arquivo.
 */
export const PALAVRAS_COMUNS_SEM_FORCA_DE_HANDOFF: readonly string[] = [
  "para",
  "pare",
  "parar",
  "chega",
  "humano",
  "humana",
  "cancelar",
];
