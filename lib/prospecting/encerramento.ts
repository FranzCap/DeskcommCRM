/**
 * Encerramento e recusa do lead — módulo leve, sem dependência, para o
 * classificador do ângulo, o drain e a varredura do resíduo lerem a MESMA
 * régua (vigia 16/dez 11:27: "Agradecemos o contato" às 09:47 durante o
 * silêncio do envio manual; o agente acordou sozinho às 10:47 dizendo que
 * ficava no aguardo — insistência depois de encerramento claro).
 *
 * Regra: encerramento/recusa pode receber no máximo uma despedida curta
 * NA HORA. Depois do silêncio, nunca acorda: despertar é só para lead sem
 * resposta que ainda espera resposta.
 */

const RECUSA =
  /n[ãa]o tenho interesse|n[ãa]o quero|para de (?:mandar|enviar)|n[ãa]o me (?:mande|chame)|remova meu|descadastr|sem interesse|n[ãa]o precisamos|n[ãa]o vou querer|\bdispenso\b/;

const ENCERRAMENTO =
  /(?:agradecemos|agrade[çc]o|obrigad[oa])\s+(?:o contato|pelo contato|pela aten[çc][ãa]o|pelo retorno)|encerramos por aqui|pode encerrar|n[ãa]o precisa (?:retornar|me chamar|ligar)|n[ãa]o precisa,? obrigad[oa]/;

/** Menu/robô que agradece e pede dígito não é encerramento humano. */
const MENU = /digite \d|menu|op[çc][ãa]o \d|atendimento autom[áa]tico|mensagem autom[áa]tica|resposta autom[áa]tica|hor[áa]rio de atendimento|fora do hor[áa]rio/;

const QUER_SEGUIR = /n[ãa]o quero perder|pode (?:mandar|enviar)|manda (?:o|a|pre[çc]o|link)|qual (?:o|a) (?:pre[çc]o|valor)/;

export function ehRecusaDoLead(texto: string): boolean {
  const t = texto.toLowerCase();
  if (QUER_SEGUIR.test(t)) return false;
  return RECUSA.test(t);
}

export function ehEncerramentoDoLead(texto: string): boolean {
  const t = texto.toLowerCase();
  if (MENU.test(t) || QUER_SEGUIR.test(t)) return false;
  return ENCERRAMENTO.test(t);
}

export function ehEncerramentoOuRecusa(texto: string): boolean {
  return ehRecusaDoLead(texto) || ehEncerramentoDoLead(texto);
}

/**
 * Mesmo desenho em regex do Postgres (lower(body) ~ $n), para a varredura
 * do resíduo excluir a última inbound encerrada/recusada na MESMA instrução
 * que insere o despertar — sem leitura-depois-escrita.
 */
export const PADRAO_SQL_ENCERRAMENTO_OU_RECUSA =
  "(n[ãa]o tenho interesse|n[ãa]o quero|para de (mandar|enviar)|n[ãa]o me (mande|chame)|remova meu|descadastr|sem interesse|n[ãa]o precisamos|n[ãa]o vou querer|dispenso|(agradecemos|agrade[çc]o|obrigad[oa]) (o contato|pelo contato|pela aten[çc][ãa]o|pelo retorno)|encerramos por aqui|pode encerrar|n[ãa]o precisa (retornar|me chamar|ligar))";
