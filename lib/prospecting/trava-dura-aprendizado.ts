/**
 * Trava na origem do aprendizado (vigia 16/dez): regra aprendida pelo
 * flywheel/agente NÃO pode contradizer a trava dura — pitch de site antes
 * de o responsável confirmar. Foi assim que o pitch saiu para atendente:
 * entrada de memória ativa mandando "atendente perguntou o assunto: diga
 * site em uma frase" entrou no prompt de várias orgs e venceu o roteiro.
 * Quem cria regra aprendida (distiller, aplicar proposta, memória via
 * agente) consulta aqui e não grava ativa. Regra alinhada ("nunca diga
 * site para atendente", "só perfil no Google") e regra do Passo 4 com o
 * dono dentro ("quando o dono confirmar, apresente o site") passam.
 * A barreira final continua sendo o validador na hora do envio
 * (`pitch_antes_responsavel` em `angulo-sdr.ts`).
 *
 * Módulo leve de propósito (sem imports): o flywheel importa isto no
 * caminho quente e não pode arrastar o módulo inteiro do roteiro.
 */
export function regraAprendidaContradizTravaDura(texto: string): boolean {
  const t = texto.toLowerCase();
  if (!/\bsite\b/.test(t)) return false;
  // Regra que PROÍBE o pitch cedo está alinhada com a trava.
  if (/\b(nunca|n[ãa]o|jamais|evite)\b[^.!?\n]{0,40}\b(diga|fale|falar|mencione|apresente|cite|conte|explique|mostre|mande|envie)\b[^.!?\n]{0,40}\bsite\b/.test(t))
    return false;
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
