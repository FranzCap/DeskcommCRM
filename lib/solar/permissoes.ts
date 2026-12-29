/**
 * Permissões do agente solar — o que o robô pode fazer sozinho, o que ele
 * pergunta antes e o que ele não pode fazer.
 *
 * Mora em `organizations.settings.solar.permissoes` (jsonb, sem tabela nova):
 * é configuração da empresa, lida pela tela `/app/solar/permissoes`, gravada
 * pela rota `PUT /api/v1/solar/permissoes` e — na frente do agente — lida por
 * quem executa a ação, via `podeAgir()`. Este módulo é PURO de propósito: a
 * obediência do agente é outra frente, mas a régua é uma só e mora aqui.
 *
 * Falha fechada: valor ausente ou malformado nunca vira "pode sozinho" nas
 * ações sensíveis — vira o jeito padrão (`ate_envio_proposta`) ou, ação a
 * ação, `pergunta`.
 */
import { z } from "zod";

export const NIVEIS = ["sozinho", "pergunta", "nao_pode"] as const;
export type Nivel = (typeof NIVEIS)[number];

export const ROTULO_DO_NIVEL: Record<Nivel, string> = {
  sozinho: "Pode sozinho",
  pergunta: "Pergunta antes",
  nao_pode: "Não pode",
};

export const ACOES_DO_AGENTE = [
  {
    id: "responder_lead",
    rotulo: "Responder o lead",
    descricao: "Responder quem escreveu no WhatsApp.",
  },
  {
    id: "abordar_lista",
    rotulo: "Abordar lista",
    descricao: "Começar conversa com contatos de uma lista.",
  },
  {
    id: "qualificar",
    rotulo: "Qualificar",
    descricao: "Perguntar consumo, telhado e o que falta para orçar.",
  },
  {
    id: "montar_proposta_isales",
    rotulo: "Montar a proposta no i.Sales",
    descricao: "Montar a proposta no sistema da empresa, com a tabela dela.",
  },
  {
    id: "enviar_prints_proposta",
    rotulo: "Enviar os prints da proposta",
    descricao: "Mandar os prints das páginas da proposta no WhatsApp.",
  },
  {
    id: "falar_preco_parcela",
    rotulo: "Falar preço e parcela",
    descricao: "Falar sistema, materiais, garantias, parcela e preço final.",
  },
  {
    id: "desconto_ate_limite",
    rotulo: "Dar desconto até o limite",
    descricao: "Conceder desconto até o percentual que a empresa definir.",
  },
  {
    id: "coletar_dados_financiamento",
    rotulo: "Coletar dados do financiamento",
    descricao: "Pedir os dados de uma vez, sem balões, para simular.",
  },
  {
    id: "subir_financiamento",
    rotulo: "Subir o financiamento",
    descricao: "Enviar a ficha para a financeira e acompanhar o retorno.",
  },
  { id: "follow_up", rotulo: "Fazer follow-up", descricao: "Retomar quem parou de responder." },
  {
    id: "marcar_visita",
    rotulo: "Marcar visita",
    descricao: "Marcar visita nos horários livres, dentro das regras da agenda.",
  },
] as const;

export type AcaoDoAgente = (typeof ACOES_DO_AGENTE)[number]["id"];
export const IDS_DAS_ACOES = ACOES_DO_AGENTE.map((a) => a.id) as [AcaoDoAgente, ...AcaoDoAgente[]];

export const JEITOS = ["so_qualifica", "ate_envio_proposta", "ate_financiamento"] as const;
export type Jeito = (typeof JEITOS)[number];

export const ROTULO_DO_JEITO: Record<Jeito, { titulo: string; descricao: string }> = {
  so_qualifica: {
    titulo: "Só qualifica",
    descricao: "O robô conversa e qualifica. Proposta, preço e financiamento são com você.",
  },
  ate_envio_proposta: {
    titulo: "Até o envio da proposta",
    descricao:
      "O robô qualifica, monta a proposta no i.Sales e apresenta. Financiamento ele pergunta antes.",
  },
  ate_financiamento: {
    titulo: "Até o financiamento aprovado",
    descricao: "O robô vai até subir o financiamento. Você só entra na decisão que ele pedir.",
  },
};

export type MapaDePermissoes = Record<AcaoDoAgente, Nivel>;

export interface PermissoesDoAgente {
  jeito: Jeito | null;
  acoes: MapaDePermissoes;
  /** Teto do desconto que o robô concede sem perguntar. `null` = sem teto salvo. */
  limite_desconto_percentual: number | null;
}

const base: MapaDePermissoes = {
  responder_lead: "sozinho",
  abordar_lista: "pergunta",
  qualificar: "sozinho",
  montar_proposta_isales: "pergunta",
  enviar_prints_proposta: "pergunta",
  falar_preco_parcela: "pergunta",
  desconto_ate_limite: "pergunta",
  coletar_dados_financiamento: "pergunta",
  subir_financiamento: "pergunta",
  follow_up: "sozinho",
  marcar_visita: "pergunta",
};

export function permissoesDoJeito(jeito: Jeito): MapaDePermissoes {
  if (jeito === "so_qualifica") {
    return {
      ...base,
      abordar_lista: "pergunta",
      montar_proposta_isales: "nao_pode",
      enviar_prints_proposta: "nao_pode",
      falar_preco_parcela: "nao_pode",
      desconto_ate_limite: "nao_pode",
      coletar_dados_financiamento: "nao_pode",
      subir_financiamento: "nao_pode",
      marcar_visita: "pergunta",
    };
  }
  if (jeito === "ate_financiamento") {
    return {
      ...base,
      abordar_lista: "sozinho",
      montar_proposta_isales: "sozinho",
      enviar_prints_proposta: "sozinho",
      falar_preco_parcela: "sozinho",
      desconto_ate_limite: "sozinho",
      coletar_dados_financiamento: "sozinho",
      subir_financiamento: "sozinho",
      marcar_visita: "sozinho",
    };
  }
  // ate_envio_proposta — o padrão do produto.
  return {
    ...base,
    abordar_lista: "sozinho",
    montar_proposta_isales: "sozinho",
    enviar_prints_proposta: "sozinho",
    falar_preco_parcela: "sozinho",
    desconto_ate_limite: "pergunta",
    coletar_dados_financiamento: "pergunta",
    subir_financiamento: "pergunta",
    marcar_visita: "sozinho",
  };
}

export const JEITO_PADRAO: Jeito = "ate_envio_proposta";

export function permissoesPadrao(): PermissoesDoAgente {
  return {
    jeito: JEITO_PADRAO,
    acoes: permissoesDoJeito(JEITO_PADRAO),
    limite_desconto_percentual: null,
  };
}

function objeto(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/**
 * Lê `organizations.settings` (ou já o objeto `settings.solar.permissoes`) e
 * devolve as permissões completas. Nunca lança: configuração velha, parcial
 * ou malformada cai no padrão ação a ação.
 */
export function lerPermissoes(settings: unknown): PermissoesDoAgente {
  const raiz = objeto(settings);
  const solar = objeto(raiz?.solar);
  const salvo = objeto(solar?.permissoes) ?? objeto(raiz?.permissoes) ?? raiz;
  if (!salvo) return permissoesPadrao();

  const jeitoSalvo = salvo.jeito;
  const jeito: Jeito | null =
    typeof jeitoSalvo === "string" && (JEITOS as readonly string[]).includes(jeitoSalvo)
      ? (jeitoSalvo as Jeito)
      : null;
  const padrao = permissoesDoJeito(jeito ?? JEITO_PADRAO);
  const acoesSalvas = objeto(salvo.acoes);

  const acoes = { ...padrao };
  for (const { id } of ACOES_DO_AGENTE) {
    const valor = acoesSalvas?.[id];
    if (typeof valor === "string" && (NIVEIS as readonly string[]).includes(valor)) {
      acoes[id] = valor as Nivel;
    } else if (acoesSalvas && id in acoesSalvas) {
      // Valor presente mas inválido: pergunta antes, nunca sozinho.
      acoes[id] = "pergunta";
    }
  }

  const limite = salvo.limite_desconto_percentual;
  return {
    jeito,
    acoes,
    limite_desconto_percentual:
      typeof limite === "number" && Number.isFinite(limite) && limite >= 0 && limite <= 100
        ? limite
        : null,
  };
}

/**
 * A pergunta que o agente faz antes de agir. Desconto acima do limite salvo
 * rebaixa `sozinho` para `pergunta` — o teto é da empresa, não do robô.
 */
export function podeAgir(
  permissoes: PermissoesDoAgente,
  acao: AcaoDoAgente,
  contexto: { desconto_percentual?: number } = {},
): Nivel {
  const nivel = permissoes.acoes[acao] ?? "pergunta";
  if (acao === "desconto_ate_limite" && nivel === "sozinho") {
    const pedido = contexto.desconto_percentual;
    const limite = permissoes.limite_desconto_percentual;
    if (pedido === undefined || limite === null || pedido > limite) return "pergunta";
  }
  return nivel;
}

const nivelSchema = z.enum(NIVEIS);

export const permissoesSchema = z
  .object({
    jeito: z.enum(JEITOS).nullable(),
    acoes: z
      .object({
        responder_lead: nivelSchema,
        abordar_lista: nivelSchema,
        qualificar: nivelSchema,
        montar_proposta_isales: nivelSchema,
        enviar_prints_proposta: nivelSchema,
        falar_preco_parcela: nivelSchema,
        desconto_ate_limite: nivelSchema,
        coletar_dados_financiamento: nivelSchema,
        subir_financiamento: nivelSchema,
        follow_up: nivelSchema,
        marcar_visita: nivelSchema,
      })
      .strict(),
    limite_desconto_percentual: z.number().min(0).max(100).nullable(),
  })
  .strict();

/** O objeto que se grava em `settings.solar.permissoes`. */
export function serializarPermissoes(p: PermissoesDoAgente): Record<string, unknown> {
  return {
    jeito: p.jeito,
    acoes: { ...p.acoes },
    limite_desconto_percentual: p.limite_desconto_percentual,
  };
}
