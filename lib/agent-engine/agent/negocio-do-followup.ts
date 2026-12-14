/**
 * O NEGÓCIO DO CONTATO NO TURNO DE IA DE UM FLUXO DE FOLLOW-UP.
 *
 * O passo `action` em modo `ai_message` escreve a mensagem com o contexto do
 * CONTATO (`get_lead_context`: nome, tags, origem, histórico). O card do
 * negócio — título, etapa, descrição e campos do funil — nunca chegava ao
 * modelo. Medido numa instalação real: o card trazia "fiz a visita na obra,
 * são 2 casas, o construtor é o Carlão, preciso falar do INSS da obra", a
 * instrução do passo mandava "leia o card do negócio", e a mensagem saiu com
 * "aquela obra que conversamos" — o modelo preencheu o vazio com generalidade,
 * porque não havia o que ler.
 *
 * QUAL NEGÓCIO: o mais recente por `updated_at`, a MESMA regra de
 * `loadRenderContext`/`loadLeadFacts` (`lib/followup/engine.ts`) e de
 * `dadosParaVariaveis` (`followup-turn.ts`). Duas regras dariam ao texto fixo e
 * à IA negócios diferentes para o mesmo contato. Mover o card de etapa carimba
 * `updated_at`, então no gatilho por etapa o negócio movido é o escolhido.
 *
 * QUAIS CAMPOS: só os do NEGÓCIO declarados no funil (`escopo` ausente ou
 * `negocio`), com o rótulo que a organização deu, e só os preenchidos. E só os
 * que o dono do funil MARCOU como legíveis pela IA (`ia_pode_ler: true`, issue
 * #4669): a marca é consentimento, e a ausência dela é DESMARCADO — campo
 * antigo sem a chave não vai ao modelo. Chave de `custom_fields` que o funil
 * não declara fica de fora — sem rótulo não há como o modelo saber o que o
 * valor significa. Arquivo fica de fora: é URL de storage, não contexto.
 *
 * EXCEÇÃO — DADO REAL DO LEAD: as chaves de `DADOS_REAIS_DO_LEAD` são dado
 * comercial da plataforma (cidade, avaliação, link do site gerado…), gravadas
 * pelo webhook de captação com significado fixo, e entram com rótulo fixo sem
 * depender de definição no funil — sem elas o turno inbound falava genérico,
 * porque `custom_fields` nunca chegava ao contexto. Se o funil já declarou a
 * mesma chave com `ia_pode_ler`, vale a declaração (sem duplicar a linha).
 *
 * NUNCA DERRUBA O TURNO: o bloco é ACRÉSCIMO. Falhou a leitura, o turno segue
 * exatamente como era antes deste arquivo existir (ver `carregarBlocoDoNegocio`).
 */
import type pg from 'pg';

import { camposDoFunil, camposLiberadosParaIa } from '@/lib/leads/campos-do-funil';
import type { CustomFieldDef } from '@/lib/schemas/settings';

/** Teto da descrição no prompt — o card pode ser um diário de obra inteiro. */
export const TETO_DA_DESCRICAO = 2000;

export interface NegocioDoFollowup {
  title: string | null;
  description: string | null;
  stage_name: string | null;
  custom_fields: Record<string, unknown> | null;
  pipeline_settings: Record<string, unknown> | null;
}

function textoLimpo(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t === '' ? null : t;
}

/**
 * Dado real do lead: chave de `custom_fields` → rótulo fixo no prompt.
 *
 * Conjunto fechado de propósito: é o que o emissor (coleta/pesquisa) grava via
 * webhook, sempre escalar. Chave nova de dado real entra AQUI, com rótulo —
 * nunca por varredura de `custom_fields` inteiro, que levaria ao modelo campo
 * sem consentimento do funil.
 */
export const DADOS_REAIS_DO_LEAD: ReadonlyArray<readonly [string, string]> = [
  ['cidade', 'Cidade'],
  ['segmento', 'Segmento'],
  ['site_url', 'Link do site gerado'],
  ['tem_site', 'Já tem site'],
  ['site_atual_url', 'Site atual'],
  ['avaliacao', 'Avaliação'],
  ['qtd_avaliacoes', 'Quantidade de avaliações'],
  ['comentarios_resumo', 'Comentários de clientes (resumo)'],
  ['endereco', 'Endereço'],
  ['concorrente', 'Concorrente'],
  ['logo_real', 'Logo real'],
  ['dados_reais', 'Dados reais'],
  ['dados_genericos', 'Dados genéricos'],
  ['fonte_dados', 'Fonte dos dados'],
  ['coletado_em', 'Coletado em'],
];

/** Escalar legível do dado real; objeto/array e vazio ficam fora (`null`). */
function valorDoDadoReal(valor: unknown): string | null {
  if (typeof valor === 'boolean') return valor ? 'Sim' : 'Não';
  if (typeof valor === 'number') return Number.isFinite(valor) ? String(valor) : null;
  if (typeof valor === 'string') return textoLimpo(valor);
  return null;
}

function rotuloDaOpcao(campo: CustomFieldDef, valor: unknown): string {
  const opcao = campo.options?.find((o) => o.value === valor);
  return opcao ? opcao.label : String(valor);
}

/** O valor do campo como uma pessoa o leria na tela; `null` = vazio, não entra. */
export function valorLegivel(campo: CustomFieldDef, valor: unknown): string | null {
  if (valor === null || valor === undefined) return null;
  if (campo.type === 'file') return null;
  if (campo.type === 'boolean') return valor === true ? 'Sim' : valor === false ? 'Não' : null;
  if (Array.isArray(valor)) {
    const itens = valor.filter((v) => v !== null && v !== undefined && String(v).trim() !== '');
    return itens.length === 0 ? null : itens.map((v) => rotuloDaOpcao(campo, v)).join(', ');
  }
  if (typeof valor === 'object') return null;
  if (campo.type === 'select' || campo.type === 'searchable_select') {
    return textoLimpo(String(valor)) === null ? null : rotuloDaOpcao(campo, valor);
  }
  return textoLimpo(String(valor));
}

/**
 * O bloco que entra no prompt. PURA. String vazia quando o negócio não tem
 * nada que valha a leitura — o chamador então não acrescenta nada.
 */
export function blocoDoNegocio(negocio: NegocioDoFollowup | null): string {
  if (!negocio) return '';
  const linhas: string[] = [];
  const titulo = textoLimpo(negocio.title);
  const etapa = textoLimpo(negocio.stage_name);
  if (titulo) linhas.push(`Título: ${titulo}`);
  if (etapa) linhas.push(`Etapa atual: ${etapa}`);

  const custom = negocio.custom_fields ?? {};
  // Só os campos que o dono do funil marcou "A IA pode ler" (#4669): a marca é
  // consentimento, e campo sem a marca fica no card — documento, dado de saúde,
  // observação interna não vão ao modelo por este caminho.
  const declarados = camposDoFunil(negocio.pipeline_settings);
  const campos = camposLiberadosParaIa(declarados, 'negocio');
  for (const campo of campos) {
    if (campo.key === 'concorrente' && custom.concorrente_conferido !== true) continue;
    if (
      campo.key === 'tem_site' &&
      typeof custom.tem_site !== 'boolean' &&
      custom.tem_site !== 'sim' &&
      custom.tem_site !== 'nao' &&
      custom.tem_site !== 'não'
    )
      continue;
    const v = valorLegivel(campo, custom[campo.key]);
    if (v !== null) linhas.push(`${campo.label}: ${v}`);
  }

  // Dado real do lead (ver `DADOS_REAIS_DO_LEAD`): entra com rótulo fixo mesmo
  // sem definição no funil. Chave que o funil já declarou com `ia_pode_ler`
  // não duplica — a linha dela já saiu (ou ficou vazia) pelo caminho acima.
  const jaDeclaradas = new Set(
    declarados.filter((campo) => campo.ia_pode_ler === true).map((campo) => campo.key),
  );
  let temDadoReal = false;
  for (const [chave, rotulo] of DADOS_REAIS_DO_LEAD) {
    if (jaDeclaradas.has(chave) && chave !== 'concorrente' && chave !== 'tem_site') continue;
    // Ângulo híbrido (peça 7): concorrente só conferido de verdade entra no
    // brief — sem conferência o campo some e o agente usa a versão sem nome.
    // `tem_site` chutado (texto livre) também não é fato.
    if (chave === 'concorrente' && custom.concorrente_conferido !== true) continue;
    if (
      chave === 'tem_site' &&
      typeof custom.tem_site !== 'boolean' &&
      custom.tem_site !== 'sim' &&
      custom.tem_site !== 'nao' &&
      custom.tem_site !== 'não'
    )
      continue;
    const v = valorDoDadoReal(custom[chave]);
    if (v !== null) {
      linhas.push(`${rotulo}: ${v}`);
      temDadoReal = true;
    }
  }

  const descricaoInteira = textoLimpo(negocio.description);
  if (descricaoInteira) {
    const descricao =
      descricaoInteira.length > TETO_DA_DESCRICAO
        ? `${descricaoInteira.slice(0, TETO_DA_DESCRICAO)}… (descrição cortada)`
        : descricaoInteira;
    linhas.push('Descrição (anotações da equipe):', descricao);
  }

  // Só título não é contexto — todo card tem um. Sem etapa, campo ou
  // descrição, o bloco não acrescenta nada que o nome do contato já não diga.
  if (linhas.length === 0 || (linhas.length === 1 && titulo)) return '';

  return [
    '## Negócio deste contato (card do CRM)',
    'O que a equipe registrou no card. É contexto INTERNO: use-o para personalizar a mensagem,',
    'sem copiar as anotações nem expor detalhe que o cliente não deveria ler. Não invente o que não está aqui.',
    ...(temDadoReal
      ? [
          'Dado real do lead acima: cite um fato real quando falar do negócio dele e nunca invente dado. ' +
            'Logo ou foto genérica nunca é a real — não afirme que é; peça o material do cliente para trocar. ' +
            'O link do site quem manda é você.',
        ]
      : []),
    ...linhas,
  ].join('\n');
}

/**
 * Lê o negócio e devolve o bloco. Erro de leitura → string vazia e um aviso no
 * log: o turno nunca cai por causa deste acréscimo.
 */
export async function carregarBlocoDoNegocio(
  pool: Pick<pg.Pool, 'query'>,
  tenantId: string,
  contactId: string,
  log?: { warn: (msg: string, fields?: Record<string, unknown>) => void },
): Promise<string> {
  try {
    const { rows } = await pool.query<NegocioDoFollowup>(
      `select l.title, l.description, s.name as stage_name, l.custom_fields, p.settings as pipeline_settings
         from crm_leads l
         left join crm_stages s on s.id = l.stage_id and s.organization_id = l.organization_id
         left join crm_pipelines p on p.id = l.pipeline_id and p.organization_id = l.organization_id
        where l.organization_id = $1 and l.contact_id = $2
        order by l.updated_at desc
        limit 1`,
      [tenantId, contactId],
    );
    return blocoDoNegocio(rows?.[0] ?? null);
  } catch (err) {
    log?.warn('bloco do negócio fora do turno — leitura falhou', {
      error: err instanceof Error ? err.message : String(err),
    });
    return '';
  }
}
