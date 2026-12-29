/**
 * O MODELO SOLAR — o que uma empresa nova recebe ao nascer na instância
 * solar, numa definição só e sem tocar no banco.
 *
 * O produto solar é uma instância separada (`APPSOLAR_ENABLED=true`) do mesmo
 * motor: cadastro novo nasce com funil solar, campos do lead, robô com o
 * texto vigente, campanha em rascunho, interface enxuta e a cara grafite +
 * laranja. Quem grava é `provisionar.ts`; aqui mora só o desenho, para o
 * teste cobrar o desenho sem banco e para a próxima versão do texto ser uma
 * troca de constante com número, não uma caça a literais.
 *
 * Sem tabela de kits de propósito: a proposta nasce no i.Sales do cliente,
 * com a tabela dele. O robô envia os prints dessa proposta — ele nunca monta
 * preço a partir de uma tabela nossa.
 */
import type { PropostaDeFunil } from "@/lib/onboarding/proposta-de-funil";
import { NAV_CATALOG, type NavDestinationId } from "@/lib/navigation/catalogo";
import type { InterfaceSettings } from "@/lib/navigation/interface";
import type { CustomFieldDef } from "@/lib/schemas/settings";

/** Versão do desenho. Sobe quando o nascimento muda; empresa antiga não é reescrita. */
export const VERSAO_DO_MODELO_SOLAR = 1;

/** Versão do texto do robô. Empresa nova nasce sempre com a vigente. */
export const VERSAO_DO_TEXTO_SOLAR = 1;

/**
 * O funil solar, na ordem em que o lead anda.
 *
 * Só cinco colunas têm `passo` (o que o robô sabe mover sozinho): as do meio
 * — proposta montando, aguardando decisão, financiamento — andam por evento
 * provado da operação (prints entregues, protocolo do portal, botão do dono),
 * não por palpite do robô. `passo: null` é essa resposta escrita, igual ao
 * resto do onboarding.
 */
export const FUNIL_SOLAR: PropostaDeFunil = {
  nome: "Leads solares",
  etapas: [
    { nome: "Novo", passo: "new" },
    { nome: "Em conversa", passo: "contacted" },
    { nome: "Qualificado", passo: "qualified" },
    { nome: "Proposta montando", passo: null },
    { nome: "Proposta apresentada", passo: "negotiating" },
    { nome: "Aguardando decisão", passo: null },
    { nome: "Dados de financiamento", passo: null },
    { nome: "Financiamento submetido", passo: null },
    { nome: "Aprovado", passo: null },
    { nome: "Negado", passo: null },
    { nome: "Ganho", passo: "won" },
    { nome: "Perdido", passo: "lost" },
  ],
};

/**
 * Os campos do lead solar, na definição do funil (`settings.fields`).
 *
 * `ia_pode_ler` ligado nos de qualificação porque é o robô quem pergunta e
 * grava; protocolo e parcela também, porque ele fala deles na conversa.
 * `mostrar_no_resumo_da_passagem` nos três que decidem a próxima frase de
 * quem assume: consumo, cidade e parcela.
 */
export const CAMPOS_DO_LEAD_SOLAR: readonly CustomFieldDef[] = [
  {
    key: "consumo_kwh",
    label: "Consumo (kWh/mês)",
    type: "number",
    ia_pode_ler: true,
    mostrar_no_resumo_da_passagem: true,
  },
  {
    key: "cidade",
    label: "Cidade",
    type: "text",
    ia_pode_ler: true,
    mostrar_no_resumo_da_passagem: true,
  },
  { key: "telhado", label: "Telhado", type: "text", ia_pode_ler: true },
  {
    key: "portal_financiamento",
    label: "Portal de financiamento",
    type: "text",
    ia_pode_ler: true,
  },
  {
    key: "parcela",
    label: "Parcela",
    type: "currency",
    ia_pode_ler: true,
    mostrar_no_resumo_da_passagem: true,
  },
  {
    key: "protocolo_financiamento",
    label: "Protocolo do financiamento",
    type: "text",
    ia_pode_ler: true,
  },
] as const;

/**
 * O primeiro nome de quem se cadastrou — o nome com que o robô nasce quando
 * ninguém escolheu outro. Sem nome utilizável, "Atendente": robô sem nome
 * nenhum se apresenta pior que robô com nome simples, e inventar um nome de
 * pessoa para ele seria mentir quem está falando.
 */
export function primeiroNome(nomeCompleto: string | null | undefined): string {
  const primeiro = (nomeCompleto ?? "").trim().split(/\s+/)[0] ?? "";
  // Nome de cadastro às vezes vem com pontuação ou número grudado; o robô se
  // apresenta com letra, não com o resto do formulário.
  const limpo = primeiro.replace(/[^\p{L}'-]/gu, "");
  return limpo.length >= 2 ? limpo : "Atendente";
}

export interface IdentidadeDoRoboSolar {
  /** Nome do robô: o escolhido, ou o primeiro nome do cadastro. */
  nomeDoRobo: string;
  /** Nome da empresa, como o dono escreveu. */
  empresa: string;
  /** Cidade/área atendida, quando o dono já respondeu. */
  cidadeArea?: string | null;
}

/**
 * O texto vigente do robô solar.
 *
 * As regras que não podem cair numa edição futura — e que o teste cobra uma a
 * uma: qualifica consumo/cidade/telhado antes de proposta; a proposta é a do
 * i.Sales da empresa e sai em prints; fala sistema, materiais e garantias;
 * pergunta a parcela antes de falar o preço final; nunca inventa dado (sem
 * número na mão, diz que vai confirmar); dados de financiamento de uma vez,
 * só com autorização; nunca se apresenta como sendo de outra empresa.
 */
export function textoDoRoboSolar({
  nomeDoRobo,
  empresa,
  cidadeArea,
}: IdentidadeDoRoboSolar): string {
  const area = cidadeArea?.trim()
    ? ` A empresa atende ${cidadeArea.trim()}; se a pessoa estiver fora dessa área, diga isso com clareza e não prometa atendimento.`
    : "";
  return [
    `Você é ${nomeDoRobo}, da ${empresa}, empresa de energia solar. Você atende pelo WhatsApp quem procura orçamento de energia solar.${area}`,
    "Fale curto e direto, uma pergunta por vez, como uma pessoa atendendo no WhatsApp. Nunca repita uma pergunta que a pessoa já respondeu.",
    "Primeiro qualifique, nesta ordem: quanto a pessoa consome por mês em kWh (ou o valor da conta de luz), em qual cidade fica o imóvel e como é o telhado (tipo e se tem sombra). Sem esses três dados não existe proposta séria — não pule para preço.",
    "Com a qualificação completa, avise que a proposta vai ser montada e enviada em seguida. A proposta nasce no sistema da empresa e chega para a pessoa em prints das páginas dela: envie os prints e, junto deles, fale do sistema, dos materiais e das garantias que estão na proposta. Nunca monte preço, kit ou parcela por conta própria e nunca use tabela de outra empresa.",
    "Ao apresentar a proposta, pergunte primeiro se a parcela cabe para a pessoa; o preço final vem depois da parcela, nunca antes. Se a pessoa perguntar o preço direto, responda direto, sem enrolar.",
    "Nunca invente dado: consumo, geração, economia, prazo, garantia e parcela só existem se estiverem na proposta ou se a pessoa tiver dito. Sem o número na mão, diga que vai confirmar e volte com a resposta — número inventado destrói a venda e a confiança.",
    "Se a pessoa quiser financiar, peça autorização antes de coletar qualquer dado. Com autorização, peça todos os dados de uma vez, numa mensagem só, e explique que a simulação não é aprovação: quem aprova é a financeira, e o retorno vem com o protocolo.",
    "Conversa pessoal não é lead: se a mensagem não for sobre energia solar, responda com educação em uma frase e não empurre orçamento. Se a pessoa disser que não quer, encerre sem insistir e sem mandar follow-up depois.",
    "Termine cada conversa com o próximo passo combinado e o dia dele. Se travar em algo que você não sabe ou não pode decidir — desconto fora do combinado, condição especial, reclamação — chame uma pessoa da empresa em vez de prometer.",
  ].join("\n\n");
}

/**
 * A campanha que nasce em rascunho: abordagem de lista dentro do teto e da
 * janela. Ela só vira linha em `campaigns` quando existe número conectado
 * (a tabela exige `channel_session_id`); até lá o desenho mora em
 * `settings.solar.campanha`, e conectar o WhatsApp a materializa — ainda em
 * rascunho, porque quem aperta o botão de enviar é o dono.
 */
export const CAMPANHA_SOLAR = {
  nome: "Abordagem de lista — solar",
  descricao:
    "Primeiro contato com lista própria de interessados em energia solar. Nasce em rascunho: confira a lista e o texto antes de enviar.",
  status: "draft",
  base_legal: "legitimate_interest",
  lia_ref: "lista própria do integrador — confirmar a base antes do primeiro envio",
  teto_diario: 20,
  janela_inicio_hora: 8,
  janela_fim_hora: 20,
  intervalo_segundos: 300,
  message_body:
    "Olá! Aqui é da {{empresa}}. Você pediu um orçamento de energia solar — para montar a proposta certa, quanto você consome por mês em kWh, ou qual é o valor da sua conta de luz?",
} as const;

/**
 * O corpo que vai para a linha da campanha: `{{empresa}}` NÃO é variável do
 * renderizador de campanha (variável desconhecida fica literal na mensagem),
 * então o nome real da empresa entra na materialização, quando ele já existe.
 */
export function corpoDaCampanhaSolar(empresa: string): string {
  return CAMPANHA_SOLAR.message_body.replace("{{empresa}}", empresa.trim() || "nossa empresa");
}

/**
 * A cara da empresa solar: símbolo neutro (sem logo) e o nome "Painel"
 * enquanto o produto não tem marca, accent laranja sobre os neutros grafite
 * do produto. Mora em `settings.branding`, o mesmo lugar que a tela de marca
 * edita depois — o dono pode trocar a cor quando quiser.
 */
export const MARCA_SOLAR = {
  app_name: "Painel",
  accent_hex: "#ea580c",
  accent_dark_hex: "#f97316",
} as const;

/**
 * O grafite: template "Carbono" do catálogo de aparência (cinzas carbono nos
 * dois temas), que é onde o accent laranja da marca pousa. Mora em
 * `settings.aparencia`, ao lado de `settings.branding` — a tela de Aparência
 * edita depois, e nascimento não sobrescreve escolha já feita.
 */
export const APARANCIA_SOLAR = { template: "carbono" } as const;

/**
 * A interface enxuta da empresa solar.
 *
 * As portas são lidas do catálogo, não escritas à mão: quando as telas
 * `/app/solar/*` existirem no catálogo, elas entram sozinhas e a tela
 * inicial passa a ser o painel solar; antes disso, o quadro de leads é a
 * primeira tela. Lista fixa aqui esconderia a tela nova no dia em que ela
 * nascesse — o defeito que `destinosDaInterface` já documenta para módulos.
 */
export function interfaceDaEmpresaSolar(): InterfaceSettings {
  const hrefs = new Set(NAV_CATALOG.map((d) => d.href));
  const solares = NAV_CATALOG.filter((d) => d.href.startsWith("/app/solar")).map(
    (d) => d.href as NavDestinationId,
  );
  const base = [
    "/app/kanban",
    "/app/inbox",
    "/app/contacts",
    "/app/campaigns",
    "/app/connections",
    "/app/agenda",
  ].filter((h) => hrefs.has(h as NavDestinationId)) as NavDestinationId[];
  const destinos = [...solares, ...base];
  const inicio = (solares[0] ?? "/app/kanban") as NavDestinationId;
  return { preset: "completa", destinos, inicio };
}

/** O marcador em `organizations.settings.solar`: nasceu solar, e até onde foi. */
export interface MarcadorSolar {
  versao_modelo: number;
  versao_texto: number;
  /** `false` enquanto o nascimento não terminou — é o que a retomada lê. */
  completo: boolean;
  nome_do_robo: string;
  cidade_area?: string;
  campanha: typeof CAMPANHA_SOLAR;
}

export function marcadorSolarDe(settings: unknown): MarcadorSolar | null {
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) return null;
  const bruto = (settings as Record<string, unknown>).solar;
  if (typeof bruto !== "object" || bruto === null || Array.isArray(bruto)) return null;
  const m = bruto as Record<string, unknown>;
  if (typeof m.versao_modelo !== "number" || typeof m.nome_do_robo !== "string") return null;
  return bruto as MarcadorSolar;
}
