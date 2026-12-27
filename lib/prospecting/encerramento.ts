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

/**
 * Recusa SECA (dono, 16/dez 14:45): pedido de parar de mandar/chamar é
 * parada única. Já "não precisa", "não quero" e "não tenho interesse"
 * ditos UMA vez são objeção suave — o SDR contorna na resposta imediata
 * (dor, comparar sem custo, link real, próximo passo) e só a repetição
 * depois do contorno vira parada. Esta régua estreita é a do turno do
 * SDR (`angulo-sdr.ts`); `ehRecusaDoLead` acima continua a régua larga
 * de quem decide DESPERTAR depois do silêncio/follow-up (drain, varredura,
 * resíduo): contorno é na hora, nunca insistência atrasada.
 */
const RECUSA_SECA =
  /para de (?:mandar|enviar|me chamar|me ligar)|pare de (?:mandar|enviar|me chamar|me ligar)|n[ãa]o me (?:mande|chame|ligue|procure)(?: mais)?|n[ãa]o precisa (?:me )?(?:mandar|retornar|chamar|ligar)|remova meu|descadastr|tira meu (?:n[úu]mero|contato)|n[ãa]o quero (?:mais )?(?:contato|receber|mensagem)|sair da lista/;

export function ehRecusaSecaDoLead(texto: string): boolean {
  const t = texto.toLowerCase();
  if (QUER_SEGUIR.test(t)) return false;
  // "Não precisa mandar de novo, já recebi" é quem já tem, não quem manda parar.
  if (/j[áa] (?:recebi|vi|chegou)/.test(t)) return false;
  return RECUSA_SECA.test(t);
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
 * Confirmação automática de recado (vigia 16/dez 12:27): o robô da empresa
 * pediu nome/placa, o agente deixou o recado certo e o robô confirmou
 * "recado registrado, equipe vai te chamar" — o agente agradeceu de novo
 * ("Obrigado pela ajuda! Fico por aqui então") em vez de silêncio. Falar
 * com robô de novo arrisca loop: confirmação automática também é robô,
 * não é humano que respondeu depois do recado.
 *
 * Conservador: só a confirmação em voz de sistema (passiva/terceira
 * pessoa — "recado registrado", "solicitação recebida", "protocolo
 * gerado"). Atendente humana em primeira pessoa ("já anotei seu recado,
 * vou passar para ele") NÃO casa: ela ajudou e pode ouvir um obrigado.
 * Dono que se apresenta na mesma mensagem também não casa.
 */
const CONFIRMACAO_AUTOMATICA_RECADO =
  /\b(?:recado|mensagem|solicita[çc][ãa]o|atendimento|chamado)\s+(?:foi\s+|j[áa]\s+foi\s+)?(?:registrad[oa]|recebid[oa]|anotad[oa]|encaminhad[oa])\b|\b(?:registramos|recebemos|anotamos|encaminhamos)\s+(?:o\s+|a\s+|seu\s+|sua\s+)?(?:recado|mensagem|solicita[çc][ãa]o)\b|\bprotocolo\s+(?:foi\s+)?(?:gerado|criado|registrado)\b|\bseu\s+(?:recado|atendimento|chamado)\s+(?:foi|est[áa])\s+(?:registrad[oa]|recebid[oa]|anotad[oa]|encaminhad[oa])\b/;

const DONO_NA_MESMA_MENSAGEM =
  /\bsou eu\b|\beu mesmo\b|\bsou (?:o|a) (?:dono|dona|respons[áa]vel|propriet[áa]ri[oa])\b|\bpode falar comigo\b/;

export function ehConfirmacaoAutomaticaDeRecado(texto: string): boolean {
  const t = texto.toLowerCase();
  if (QUER_SEGUIR.test(t) || DONO_NA_MESMA_MENSAGEM.test(t)) return false;
  return CONFIRMACAO_AUTOMATICA_RECADO.test(t);
}

/**
 * Mesmo desenho em regex do Postgres (lower(body) ~ $n), para a varredura
 * do resíduo excluir a última inbound encerrada/recusada na MESMA instrução
 * que insere o despertar — sem leitura-depois-escrita.
 */
export const PADRAO_SQL_ENCERRAMENTO_OU_RECUSA =
  "(n[ãa]o tenho interesse|n[ãa]o quero|para de (mandar|enviar)|n[ãa]o me (mande|chame)|remova meu|descadastr|sem interesse|n[ãa]o precisamos|n[ãa]o vou querer|dispenso|(agradecemos|agrade[çc]o|obrigad[oa]) (o contato|pelo contato|pela aten[çc][ãa]o|pelo retorno)|encerramos por aqui|pode encerrar|n[ãa]o precisa (retornar|me chamar|ligar))";

/**
 * Mesmo desenho em regex do Postgres para a confirmação automática de
 * recado: o resíduo do silêncio não acorda conversa cuja última inbound
 * é o robô confirmando o recado — silêncio, sem agradecer de novo.
 */
export const PADRAO_SQL_CONFIRMACAO_AUTOMATICA_RECADO =
  "((recado|mensagem|solicita[çc][ãa]o|atendimento|chamado) (foi |j[áa] foi )?(registrad[oa]|recebid[oa]|anotad[oa]|encaminhad[oa])|(registramos|recebemos|anotamos|encaminhamos) (o |a |seu |sua )?(recado|mensagem|solicita[çc][ãa]o)|protocolo (foi )?(gerado|criado|registrado)|seu (recado|atendimento|chamado) (foi|est[áa]) (registrad[oa]|recebid[oa]|anotad[oa]|encaminhad[oa]))";
