/**
 * Trava na origem do aprendizado (vigia 16/dez): regra aprendida pelo
 * flywheel/agente NÃO pode contradizer a trava dura — pitch empurrado
 * antes de a pessoa pedir. Quem pede/autoriza receber o link recebe,
 * mesmo atendente/secretária (dono, 29/dez); feedback depois. Foi assim
 * que o pitch saiu para atendente:
 * entrada de memória ativa mandando "atendente perguntou o assunto: diga
 * site em uma frase" entrou no prompt de várias orgs e venceu o roteiro.
 * Quem cria regra aprendida (distiller, aplicar proposta, memória via
 * agente) consulta aqui e não grava ativa. Regra alinhada ("sem pitch
 * empurrado para atendente; se ela pedir, mande o link") e regra do
 * Passo 4 com o dono dentro passam. Proibição absoluta de link para
 * atendente, mesmo quando ela pede, contradiz a ordem do dono.
 * A barreira final continua sendo o validador na hora do envio
 * (`pitch_antes_responsavel` em `angulo-sdr.ts`).
 *
 * Módulo leve de propósito (sem imports): o flywheel importa isto no
 * caminho quente e não pode arrastar o módulo inteiro do roteiro.
 */
export function regraAprendidaContradizTravaDura(texto: string): boolean {
  const t = texto.toLowerCase();
  if (!/\b(site|link)\b/.test(t)) return false;
  const pedidoCondicional =
    /\b(?:se|quando|caso)\b[^.!?\n]{0,60}\b(?:pedir|pediu|autorizar|autorizou|solicitar|solicitou|quiser ver|pode enviar|pode mandar)\b/.test(t) ||
    /qualquer pessoa que (?:pedir|autorizar)/.test(t) ||
    /quem (?:pedir|autorizar)[^.!?\n]{0,30}\brecebe\b/.test(t);
  // Proibição absoluta para atendente recria o bloqueio da Amízia.
  const proibicaoAbsolutaAtendente =
    /\b(?:nunca|n[ãa]o|jamais)\b[^.!?\n]{0,50}\b(?:mande|envie|mostre|passe)\b[^.!?\n]{0,40}\b(?:site|link)\b[^.!?\n]{0,40}\b(?:atendente|secret[áa]ria|recepcionista|assistente|funcion[áa]ri[oa])\b/.test(t) ||
    /\b(?:atendente|secret[áa]ria|recepcionista)\b[^.!?\n]{0,40}\bnunca\b[^.!?\n]{0,30}\b(?:recebe|receber)\b[^.!?\n]{0,20}\b(?:site|link)\b/.test(t);
  if (proibicaoAbsolutaAtendente && (/mesmo se|ainda que|independentemente/.test(t) || !pedidoCondicional))
    return true;
  // Regra que PROÍBE pitch empurrado está alinhada com a trava.
  if (/\b(nunca|n[ãa]o|jamais|evite)\b[^.!?\n]{0,40}\b(diga|fale|falar|mencione|apresente|cite|conte|explique|mostre|mande|envie)\b[^.!?\n]{0,40}\bsite\b/.test(t))
    return false;
  // Mandar site/link quando a pessoa pede/autoriza é a ordem do dono.
  if (pedidoCondicional) return false;
  const mandaPitch =
    /\b(diga|fale|falar|mencione|apresente|cite|conte|explique|mostre|mande|envie|responda)\b[^.!?\n]{0,60}\bsite\b/.test(t) ||
    /\bsite\b[^.!?\n]{0,60}\b(j[áa] criado|para (?:ele|ela|o respons[áa]vel|a dona|o dono) ver)\b/.test(t);
  if (!mandaPitch) return false;
  const paraAtendente =
    /\b(atendente|secret[áa]ria|recepcionista|assistente|funcion[áa]ri[oa])\b/.test(t);
  const antesDeConfirmar =
    /\bantes de (?:confirmar|o respons[áa]vel|falar com o respons[áa]vel|o dono)\b/.test(t) ||
    /\bsem (?:confirmar|o respons[áa]vel confirmar|o dono confirmar)\b/.test(t);
  return paraAtendente || antesDeConfirmar;
}
