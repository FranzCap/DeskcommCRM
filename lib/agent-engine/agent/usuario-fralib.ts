/**
 * Quem atende o USUÁRIO da FraLib quando ele escreve no 92.
 *
 * ═══ A regra do 92 (decisão do dono, 2026-12-03 23:10 -03) ═══
 *
 * O agente de atendimento no 92 atende 24/7; quando chega mensagem no 92, ele
 * vê se o número está no banco de usuários da FraLib — se for usuário,
 * responde de um jeito (atendimento ao usuário); se for lead do site, responde
 * outro agente (vendas); não pode deixar de atender ninguém.
 *
 * A verificação (23:15 -03) mostrou que a checagem NÃO existia: quem é usuário
 * e quem é lead era decidido pelo texto da mensagem (classificação de
 * intenção), não por quem a pessoa é; sem match, caía no SDR (vendas). Para
 * cumprir a regra, o degrau novo em `resolveTurnAgent` consulta os usuários —
 * e as decisões (b) e (c), pendentes desde 03/dez, foram tomadas em 06/dez
 * (Peça 23, decisão de CEO/engenheiro com os dados ao vivo):
 *
 * (b) QUAL AGENTE ATENDE O USUÁRIO, E SE A CHECAGEM VENCE A ORIGEM.
 * Quem atende é o agente de suporte que JÁ EXISTE — "Agente Suporte &
 * Atendimento Técnico (FraLib)" (`4a4a4a4a-…`, versão publicada `3a89df7e`),
 * membro 3 do roteador 159ccc89 com a intenção "Suporte Técnico & Ajuda
 * Operacional". Nenhum agente novo, nenhum prompt novo: o que muda é QUEM
 * chega até ele — a identidade (usuário), e não só a intenção classificada.
 * E SIM, a checagem vence a origem campanha/fila: o degrau fica ACIMA dos
 * degraus 0/0b/0c. A regra do dono é keyed em QUEM a pessoa é, não no fio
 * da conversa; a origem é o motivo de o fio existir, a identidade é o fato
 * mais fundamental — e o erro de origem-vencendo é o pior: um usuário pagante
 * com o site fora do ar receberia um pitch de vendas e nenhuma ajuda. O erro
 * inverso não existe: lead não está no espelho de usuários, então nunca cai
 * no suporte por engano; e o usuário que também é lead de site resolve para
 * o suporte, que pode passar a conversa para vendas (a ferramenta de
 * transferência existe) — enquanto o contrário (usuário com problema
 * recebendo venda) perde o cliente. A ÚNICA coisa acima da checagem é a
 * passagem EXPLÍCITA (#4318): quem foi passado de propósito para outro
 * agente por uma pessoa (ou pelo próprio agente) não volta sozinho — a
 * decisão deliberada vence a regra automática, como já vale para os degraus
 * de campanha/fila. O sticky comum NÃO segura: o envio da fila carimba o
 * agente da fila como sticky, e se o sticky segurasse, a checagem nunca
 * venceria a fila na prática — a decisão (b) viraria letra morta.
 *
 * (c) O QUE É "RESPONDER DE UM JEITO" PARA O USUÁRIO.
 * É o atendimento de suporte, não a venda — e o "jeito" já está no agente de
 * suporte publicado, não é texto novo aqui: ele se apresenta como suporte da
 * FraLib, diagnostica a CONTA do usuário com as ferramentas dele ANTES de
 * responder (situação da conta, créditos, sessão de WhatsApp, sites com erro
 * ou travados), responde em pt-BR, curto e sem jargão, e resolve a causa. O
 * que ele NÃO faz é o que separa os dois "jeitos": nunca trata o usuário
 * como lead (sem qualificação, sem roteiro de venda, sem oferta de site e
 * sem pedir os dados do negócio como se prospectasse); nunca envia o link
 * de abordagem nem o pitch do SDR; se o usuário pergunta de plano ou
 * compra, informa e oferece passar para vendas — não vende. Se não resolve,
 * passa para humano e DIZ isso ao usuário — nunca some. O backstop do
 * silêncio é o aviso de turno sem resposta (migration 9526, já ao ar): o
 * turno que roda e fica mudo duas vezes avisa o dono pela outbox.
 *
 * ═══ De onde sai "é usuário" ═══
 *
 * O banco de usuários mora na FraLib (`fralib-postgres-1`, `public.users`,
 * telefone em `users.telefone`, só dígitos, DDD + número, sem DDI — medido
 * ao vivo 06/dez: 65 usuários, 57 com telefone). O turno do CRM não lê esse
 * banco — outro servidor, outro Postgres — e não faz HTTP no caminho quente.
 * A fonte da checagem é o ESPELHO no próprio banco do CRM,
 * `fralib_usuarios_espelho` (migration 9528), no molde da cópia por tenant
 * (`fralib_tenant_settings`, 9519): a ponte da FraLib alimenta o espelho
 * (cadastro e troca de telefone) e o turno lê uma linha indexada por
 * telefone. Enquanto o espelho estiver vazio, o degrau é inerte — o
 * comportamento é byte-idêntico ao de hoje. O backfill e a escrita pela
 * ponte são peça à parte, no lado da FraLib; este arquivo só LÊ o espelho.
 *
 * O que NÃO é fonte: as etiquetas do contato. `usuario_saas` existe num
 * contato só, na outra organização (a do 8513), e os demais usuários
 * conhecidos não têm etiqueta nenhuma — etiqueta não é cadastro. Nem
 * `client_recognized_at`/`client_tag_by_system`: colunas mortas, nenhum
 * código as escreve.
 *
 * ═══ Só o 92 ═══
 *
 * A regra é do NÚMERO 92, não do produto: o degrau só roda quando a sessão
 * é a do 92 (`channelSessionId` = `SESSAO_92_ID`) e a org é a dele. Outra
 * instalação não tem esse número — e, mesmo sem a trava, o espelho vazio a
 * deixaria inerte. O agente de suporte e a sessão são ids fixos, no molde
 * do mapa `AGENTE_POR_ORIGEM`: são identidades da operação, não config.
 *
 * ═══ Só mensagem que CHEGA ═══
 *
 * O degrau só vale no turno com inbound (`signal !== null`). O follow-up
 * (sem mensagem, regra 6) mantém o agente da conversa: o follow-up é da
 * fila, não uma resposta a algo que o usuário disse — e a regra fala de
 * mensagem que chega. A conversa que nasceu da fila e cujo usuário responde
 * é inbound, então a checagem a alcança.
 *
 * ═══ Falha ABERTA ═══
 *
 * Como os degraus de campanha/fila: `null` em qualquer dúvida — contato sem
 * telefone, telefone que não normaliza, telefone fora do espelho, erro de
 * consulta, banco que demorou demais. Falhar aqui não pode calar o
 * atendimento — o turno segue pela régua normal (roteador, agente do
 * número, genérico).
 */
import type pg from "pg";

/** A sessão do 92 — `channel_sessions`, telefone 554192049684, WORKING (ao vivo 06/dez/2026). */
export const SESSAO_92_ID = "60a87f28-0489-4af1-8ffb-cb962cb84bde";
/** A org do 92 — a organização dona da sessão acima. */
export const ORG_92_ID = "92049684-0000-4000-8000-000000000001";
/**
 * O agente de suporte da FraLib — "Agente Suporte & Atendimento Técnico
 * (FraLib)", versão publicada `3a89df7e`, membro 3 do roteador 159ccc89
 * ("Suporte Técnico & Ajuda Operacional"). Verificado ao vivo 06/dez/2026.
 */
export const AGENTE_SUPORTE_FRALIB_ID = "4a4a4a4a-4a4a-44a4-4a4a-4a4a4a4a4a4a";

/**
 * Teto de tempo das duas leituras juntas.
 *
 * O mesmo teto do degrau da fila: um `await` sem limite no caminho quente do
 * agente é defeito por si só. Meio segundo é muito mais que duas leituras
 * indexadas precisam, e estourar aqui só significa seguir pela régua do
 * número.
 */
const TETO_MS = 500;

/**
 * O telefone do cadastro normalizado para a chave do espelho.
 *
 * A FraLib guarda DDD + número, só dígitos, sem DDI — mas em DOIS formatos:
 * o novo (11 dígitos, `51999675737`) e o antigo, sem o nono dígito (10
 * dígitos, `5199675737` — o cadastro do Rudinei, 82, está assim). Medido ao
 * vivo 06/dez: 38 usuários com 11 dígitos, 4 com 10 — e os 4 são móveis
 * antigos (o número começa com 9). O contato do CRM chega com DDI
 * (`+5551999675737`) e também nos dois formatos.
 *
 * A chave é a forma CANÔNICA: DDD + 9 dígitos (11 dígitos). O móvel antigo
 * ganha o `9` depois do DDD — no Brasil o nono dígito foi PREPENDIDO a todo
 * móvel, então `5199675737` e `51999675737` são a MESMA linha, não dois
 * números. O fixo (8 dígitos começando com 2–5) NÃO ganha `9`: fixo não
 * mudou, e completar o `9` ali casaria a linha errada. Sem essa regra o
 * Rudinei — o usuário que motivou a peça — não casaria nunca: o cadastro
 * dele tem 10 dígitos e o WhatsApp dele tem 11.
 *
 * A MESMA regra vale na escrita do espelho (ponte/backfill, lado FraLib):
 * a chave gravada é a canônica, e a leitura aqui aplica a mesma função —
 * um lado só não basta. Sem DDD (8–9 dígitos) não há como casar com
 * segurança — `null`, e o turno segue pela régua normal.
 */
export function normalizarTelefoneParaEspelho(telefone: string | null | undefined): string | null {
  if (telefone === null || telefone === undefined) return null;
  const digitos = telefone.replace(/\D/g, "");
  if (digitos.length === 0) return null;
  const semDdi = digitos.length > 11 && digitos.startsWith("55") ? digitos.slice(2) : digitos;
  if (semDdi.length === 11) return semDdi;
  if (semDdi.length === 10) {
    // Móvel antigo (8 dígitos começando com 6–9): ganha o nono dígito.
    // Fixo (começando com 2–5): fica como está — pode casar com um fixo
    // gravado, nunca com um móvel.
    const primeiroDoNumero = semDdi[2];
    if (primeiroDoNumero !== undefined && "6789".includes(primeiroDoNumero)) {
      return `${semDdi.slice(0, 2)}9${semDdi.slice(2)}`;
    }
    return semDdi;
  }
  return null;
}

/**
 * O id do tenant da FraLib dono deste contato, ou `null`.
 *
 * `null` em qualquer dúvida: contato sem telefone, telefone que não
 * normaliza, telefone fora do espelho, erro de consulta, ou banco que
 * demorou demais. A presença no espelho é o que decide — o `status` do
 * usuário (ativo, trial, vencido) NÃO filtra: usuário com plano vencido que
 * escreve pedindo ajuda é caso de suporte (é quem chama para renovar), não
 * de venda; filtrar por status o mandaria para o SDR.
 */
export async function ehUsuarioFralib(
  db: pg.Pool,
  tenantId: string,
  leadId: string,
): Promise<number | null> {
  return comTeto(async () => {
    const { rows: contatos } = await db.query<{ phone_number: string | null }>(
      `select phone_number from contacts where organization_id = $1 and id = $2 limit 1`,
      [tenantId, leadId],
    );
    const normalizado = normalizarTelefoneParaEspelho(contatos[0]?.phone_number ?? null);
    if (normalizado === null) return null;
    const { rows } = await db.query<{ tenant_id: number }>(
      `select tenant_id from fralib_usuarios_espelho where telefone_normalizado = $1 limit 1`,
      [normalizado],
    );
    return rows[0]?.tenant_id ?? null;
  });
}

/**
 * CORRE AS LEITURAS COM TETO DE TEMPO, e transforma qualquer dúvida em `null`.
 *
 * `Promise.race` e não `statement_timeout`: o teto tem de valer também quando a
 * conexão nem chega a ser obtida (pool esgotado), que é exatamente o caso em que
 * o turno ficaria pendurado. Falhar aqui não pode calar o atendimento — quem
 * chama segue pela régua do número.
 */
async function comTeto(consulta: () => Promise<number | null>): Promise<number | null> {
  try {
    const resultado = await Promise.race([
      consulta(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), TETO_MS)),
    ]);
    return resultado;
  } catch {
    return null;
  }
}
