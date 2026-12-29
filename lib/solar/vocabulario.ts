/**
 * Vocabulário fechado das tabelas `solar_*` (migration 9533) — a MESMA lista
 * dos CHECKs do banco, cobrada pelo invariante
 * `tests/invariants/vocabulario-banco-x-typescript.test.ts`. Rotas, telas e
 * o agente leem daqui; ninguém escreve o literal solto.
 */

export const TIPOS_DE_DECISAO = ["desconto", "visita", "assumir_conversa", "outro"] as const;
export type TipoDeDecisao = (typeof TIPOS_DE_DECISAO)[number];
export const ROTULO_DO_TIPO_DE_DECISAO: Record<TipoDeDecisao, string> = {
  desconto: "Desconto",
  visita: "Visita",
  assumir_conversa: "Assumir a conversa",
  outro: "Outra decisão",
};

export const STATUS_DA_DECISAO = ["pendente", "aprovada", "recusada", "vencida"] as const;
export type StatusDaDecisao = (typeof STATUS_DA_DECISAO)[number];

export const AUTORES_DA_OPERACAO = ["empresa", "operacao"] as const;
export type AutorDaOperacao = (typeof AUTORES_DA_OPERACAO)[number];

export const STATUS_DO_ACESSO = ["pendente", "conectado", "revogado"] as const;
export type StatusDoAcesso = (typeof STATUS_DO_ACESSO)[number];
export const ROTULO_DO_STATUS_DO_ACESSO: Record<StatusDoAcesso, string> = {
  pendente: "Pendente",
  conectado: "Conectado",
  revogado: "Revogado",
};

export const REGISTROS_DO_ACESSO = ["cadastrou", "conectou", "usou", "revogou", "falhou"] as const;
export type RegistroDoAcesso = (typeof REGISTROS_DO_ACESSO)[number];

export const STATUS_DO_FINANCIAMENTO = [
  "a_subir",
  "enviado",
  "em_analise",
  "aprovado",
  "recusado",
  "assinado",
  "cancelado",
] as const;
export type StatusDoFinanciamento = (typeof STATUS_DO_FINANCIAMENTO)[number];
export const ROTULO_DO_STATUS_DO_FINANCIAMENTO: Record<StatusDoFinanciamento, string> = {
  a_subir: "A subir",
  enviado: "Enviado",
  em_analise: "Em análise",
  aprovado: "Aprovado",
  recusado: "Recusado",
  assinado: "Assinado",
  cancelado: "Cancelado",
};

/** Tipos de atividade na timeline do lead (coluna sem CHECK, constante única). */
export const ATIVIDADE_DECISAO_SOLAR = "solar_decisao";
export const ATIVIDADE_FINANCIAMENTO_SOLAR = "solar_financiamento";
