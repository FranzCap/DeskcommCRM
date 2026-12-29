/**
 * ESTADO ATUAL DO CONTATO — o fato relido que entra em TODO turno.
 *
 * ## O defeito que este arquivo fecha
 *
 * O guia/oferta que o sistema enfileira carrega o estado real da conta no
 * payload (`context_snapshot`, ver `abordagem-inicial-central.ts`). Mas o
 * turno de RESPOSTA — a pessoa escreveu e o agente responde — só tinha o
 * histórico da conversa. Medido em 28/12/2026: o cadastro já tinha WhatsApp
 * conectado, 5 sites prontos e o primeiro envio feito; a pessoa escreveu
 * "testei sim, só que não deu" e o agente respondeu que o próximo passo era
 * "gerar o 1º site", pelo histórico velho. Segunda resposta com estado
 * velho na mesma noite.
 *
 * ## O contrato
 *
 * Quem conhece o estado grava em `contacts.custom_fields`:
 *   - `estado_atual`: texto (ou objeto, vira JSON) com o estado real;
 *   - `estado_atual_em`: ISO 8601 de quando foi relido.
 *
 * O turno lê do contato NESTE turno (nunca de payload velho) e injeta no
 * sufixo por-lead, com a instrução junto do dado: estado atual vence
 * histórico. Sem estado gravado, silêncio — nunca estado inventado.
 * Genérico: nenhum tenant, número ou produto é conhecido deste arquivo.
 */

/** Teto do texto do estado que entra no prompt — estado é resumo, não dossiê. */
const MAX_CHARS_DO_ESTADO = 4_000;

function textoDoEstado(valor: unknown): string | null {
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
 * O bloco do estado atual para o sufixo do turno. Puro: recebe o
 * `custom_fields` do contato e devolve '' quando não há estado — bloco
 * vazio não entra no prompt.
 */
export function blocoDoEstadoAtualDoContato(customFields: unknown): string {
  if (customFields === null || typeof customFields !== 'object') return '';
  const campos = customFields as Record<string, unknown>;
  const estado = textoDoEstado(campos.estado_atual);
  if (estado === null) return '';
  const em =
    typeof campos.estado_atual_em === 'string' && campos.estado_atual_em.trim() !== ''
      ? campos.estado_atual_em.trim()
      : null;
  return [
    '## Estado atual desta conta (relido do sistema)',
    em !== null ? `Relido em ${em}.` : 'Sem data de releitura registrada.',
    estado,
    'Este estado VENCE o histórico da conversa: se o histórico diz que falta ' +
      'conectar, gerar, enviar ou pagar e este estado mostra que já foi feito, ' +
      'vale este estado — nunca peça de novo um passo já feito. Se houver um ' +
      'link neste estado, use exatamente esse link; se não houver, não invente link.',
  ].join('\n');
}

interface PoolMinimo {
  query<T>(sql: string, params: unknown[]): Promise<{ rows: T[] }>;
}

/**
 * Lê o estado atual do contato neste turno. Falha de leitura degrada para
 * bloco vazio (o turno segue pelo histórico, como antes) — nunca derruba
 * a resposta da pessoa por um campo de contexto.
 */
export async function lerBlocoDoEstadoAtualDoContato(
  pool: PoolMinimo,
  organizationId: string,
  contactId: string,
  aoFalhar?: (erro: unknown) => void,
): Promise<string> {
  try {
    const { rows } = await pool.query<{ custom_fields: unknown }>(
      `select custom_fields from contacts
        where organization_id = $1 and id = $2`,
      [organizationId, contactId],
    );
    return blocoDoEstadoAtualDoContato(rows[0]?.custom_fields);
  } catch (erro) {
    aoFalhar?.(erro);
    return '';
  }
}
