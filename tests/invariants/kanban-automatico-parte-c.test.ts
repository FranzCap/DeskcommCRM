import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { sql } from "./gov-helpers";

/**
 * KANBAN AUTOMÁTICO, PARTE C — A MIGRATION 9525 FAZ O QUE DIZ (e só isso).
 *
 * Contra o banco real com o `baseline.sql` aplicado. Cada sonda roda num
 * `begin … rollback` com as próprias fixtures, então nenhuma depende de outra
 * e nada persiste: o estado "defasado" (fonte nascendo em Abordado D0, funil
 * sem `chamar-humano`) é SEMEADO aqui, e o texto da migration é executado
 * de verdade — não uma cópia dele.
 *
 * O que cada grupo fixa, e o CONTROLE de cada um (sem ele o verde não prova):
 *
 *   - a fonte "FraLib Engine - Site Generation Handoff" passa a nascer em
 *     Lead Capturado (o estágio com hint `new` do PRÓPRIO funil dela);
 *   - a etapa `chamar-humano` nasce UMA vez em cada funil SDR, com hint
 *     NULL, `requires_human` false, sem ser ganho nem perda, na posição
 *     max+10 — e NÃO nasce em funil que não é SDR;
 *   - nenhum lead muda de estágio: adicionar a etapa não move ninguém;
 *   - reaplicar a migration é no-op: nem a fonte nem a contagem de etapas
 *     mudam na segunda passada (a idempotência que o deploy precisa, já que
 *     a migration e o apêndice do `baseline.sql` rodam em instalações
 *     diferentes).
 */

const MIGRACAO = readFileSync(
  join(process.cwd(), "supabase/migrations/20261204230000_9525_kanban_automatico_parte_c.sql"),
  "utf8",
);

const ORG = "dddddddd-9524-4000-8000-000000000001";
const PIPE_SDR = "dddddddd-9524-4000-8000-000000000002";
const PIPE_OUTRO = "dddddddd-9524-4000-8000-000000000003";
const S_NEW = "dddddddd-9524-4000-8000-000000000011";
const S_CONT = "dddddddd-9524-4000-8000-000000000012";
const S_QUAL = "dddddddd-9524-4000-8000-000000000013";
const S_NEG = "dddddddd-9524-4000-8000-000000000014";
const S_WON = "dddddddd-9524-4000-8000-000000000015";
const S_LOST = "dddddddd-9524-4000-8000-000000000016";
const S_PED = "dddddddd-9524-4000-8000-000000000017";
const FONTE = "dddddddd-9524-4000-8000-000000000021";
const LEAD = "dddddddd-9524-4000-8000-000000000031";

/**
 * O estado defasado, como o tenant 2 estava antes da migration: a fonte do
 * FraLib Engine nasce em Abordado D0 (hint `contacted`) e o funil SDR tem
 * os 6 estágios originais, sem `chamar-humano`. Um lead já está parado em
 * Abordado D0 — é ele que prova que a migration não move ninguém.
 */
const FIXTURES = `
insert into public.organizations (id, slug, legal_name, display_name)
  values ('${ORG}', 'org-9524', 'Org 9524', 'Org 9524') on conflict do nothing;
-- O trigger trg_seed_default_pipeline_for_org já criou "Pedidos"/"pedidos"
-- ao inserir a org (funil padrão, is_default=true). O segundo funil usa
-- outro slug para não colidir em uniq_crm_pipelines_org_slug.
insert into public.crm_pipelines (id, organization_id, name, slug)
  values
    ('${PIPE_SDR}', '${ORG}', 'Prospeccao SDR & Demonstracao', 'prospeccao-sdr'),
    ('${PIPE_OUTRO}', '${ORG}', 'Outros', 'outros')
  on conflict do nothing;
insert into public.crm_stages (id, organization_id, pipeline_id, name, slug, position, color, agent_stage_hint, is_won, is_lost)
  values
    ('${S_NEW}', '${ORG}', '${PIPE_SDR}', 'Lead Capturado', 'lead-capturado', 10, '#3B82F6', 'new', false, false),
    ('${S_CONT}', '${ORG}', '${PIPE_SDR}', 'Abordado D0 / Aguardando Resposta', 'site-gerado-d0', 20, '#F59E0B', 'contacted', false, false),
    ('${S_QUAL}', '${ORG}', '${PIPE_SDR}', 'Diagnóstico (SPIN)', 'followup-cadencia', 30, '#8B5CF6', 'qualifying', false, false),
    ('${S_NEG}', '${ORG}', '${PIPE_SDR}', 'Demonstração / Negociação', 'demonstracao-sdr', 40, '#EC4899', 'negotiating', false, false),
    ('${S_WON}', '${ORG}', '${PIPE_SDR}', 'Fechado (Cliente)', 'fechado', 50, '#10B981', 'won', true, false),
    ('${S_LOST}', '${ORG}', '${PIPE_SDR}', 'Sem Interesse / Encerrado', 'sem-interesse', 60, '#EF4444', 'lost', false, true),
    ('${S_PED}', '${ORG}', '${PIPE_OUTRO}', 'Novo', 'novo', 10, '#3B82F6', 'new', false, false)
  on conflict do nothing;
insert into public.webhook_sources (id, organization_id, name, path_token, default_pipeline_id, default_stage_id)
  values ('${FONTE}', '${ORG}', 'FraLib Engine - Site Generation Handoff', 'tok-kanban-9524', '${PIPE_SDR}', '${S_CONT}')
  on conflict do nothing;
insert into public.crm_leads (id, organization_id, pipeline_id, stage_id, title)
  values ('${LEAD}', '${ORG}', '${PIPE_SDR}', '${S_CONT}', 'Lead de prova 9524')
  on conflict do nothing;
`;

/**
 * Roda as fixtures + o texto da migration (+ `extra`, quando o caso pede uma
 * segunda passada) + as sondas, tudo numa transação desfeita; devolve uma
 * linha por SELECT, na ordem.
 *
 * psql -tA devolve as etiquetas de comando junto com os resultados (BEGIN,
 * INSERT 0 1, UPDATE 1, ROLLBACK): os resultados dos SELECTs são as últimas
 * N linhas antes do ROLLBACK — onde N é a quantidade de SELECTs da sonda.
 * Ler as primeiras linhas pega o BEGIN, não um resultado.
 */
function sonda(selects: string, extra = ""): string[] {
  const saida = sql(`begin;\n${FIXTURES}\n${MIGRACAO}\n${extra}\n${selects}\nrollback;`);
  const linhas = saida.split("\n").filter((l) => l !== "");
  const quantos = selects
    .split("\n")
    .filter((l) => l.trim().toLowerCase().startsWith("select")).length;
  const ultima = linhas[linhas.length - 1];
  if (ultima !== "ROLLBACK" || quantos === 0 || linhas.length < quantos + 1) {
    throw new Error(`saída inesperada do psql: ${saida}`);
  }
  return linhas.slice(-quantos - 1, -1);
}

describe("migration 9525 — kanban automático, parte C", () => {
  it("a fonte passa a nascer em Lead Capturado (hint `new` do próprio funil)", () => {
    const [novo] = sonda(
      `select default_stage_id = '${S_NEW}' from public.webhook_sources where id = '${FONTE}';`,
    );
    expect(novo).toBe("t");
  });

  it("a etapa `chamar-humano` nasce uma vez no funil SDR, com os atributos certos", () => {
    const [quantas, atributos] = sonda(
      `select count(*) from public.crm_stages where pipeline_id = '${PIPE_SDR}' and slug = 'chamar-humano';\n` +
        `select position = 70 and agent_stage_hint is null and requires_human = false ` +
        `and is_won = false and is_lost = false and is_archived = false ` +
        `and color = '#F97316' and name = 'Chamar humano' ` +
        `from public.crm_stages where pipeline_id = '${PIPE_SDR}' and slug = 'chamar-humano';`,
    );
    expect(quantas).toBe("1");
    expect(atributos).toBe("t");
  });

  it("o funil que não é SDR não ganha a etapa", () => {
    const [quantas] = sonda(
      `select count(*) from public.crm_stages where pipeline_id = '${PIPE_OUTRO}' and slug = 'chamar-humano';`,
    );
    expect(quantas).toBe("0");
  });

  it("nenhum lead muda de estágio — adicionar a etapa não move ninguém", () => {
    const [parado] = sonda(
      `select stage_id = '${S_CONT}' from public.crm_leads where id = '${LEAD}';`,
    );
    expect(parado).toBe("t");
  });

  it("reaplicar a migration é no-op: nem a fonte nem a etapa mudam na segunda passada", () => {
    const [fonte, quantas] = sonda(
      `select default_stage_id = '${S_NEW}' from public.webhook_sources where id = '${FONTE}';\n` +
        `select count(*) from public.crm_stages where pipeline_id = '${PIPE_SDR}' and slug = 'chamar-humano';`,
      MIGRACAO,
    );
    expect(fonte).toBe("t");
    expect(quantas).toBe("1");
  });
});
