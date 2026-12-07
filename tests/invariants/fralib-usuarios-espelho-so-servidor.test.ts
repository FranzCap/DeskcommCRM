import { describe, expect, it } from "vitest";

import { countAs, GOV_AGENT_A, sql } from "./gov-helpers";

/**
 * `fralib_usuarios_espelho` (migration 9528) é EXCLUSIVA DO SERVIDOR — é o
 * mapa telefone → tenant da FraLib que o degrau -1 da regra do 92 lê para
 * decidir se o contato é usuário (e o suporte atende) ou lead (e vendas
 * atende). Escrita só pela ponte da FraLib e pelo backfill, lida só pelo
 * turno, ambos via service role.
 *
 * ─── Por que este arquivo existe ─────────────────────────────────────────────
 *
 * A tabela NÃO tem `organization_id`: o mapa é global à instalação (um
 * telefone pertence a um tenant da FraLib), então a varredura de completude
 * ("toda tabela com `organization_id` tem RLS") não a enxerga — e é
 * exatamente por isso que a prova tem de existir aqui, à mão. Sem ela, a
 * tabela nasceria sem RLS e o PostgREST a serviria com a anon key + o JWT
 * de qualquer usuário logado — o mapa inteiro de usuários da FraLib, com
 * telefone e tenant, aberto.
 *
 * A prova é a de "tabela do servidor", no molde da `cobranca_planos` (0583):
 * RLS ligada sem policy nenhuma (nega tudo para os papéis de navegador) e
 * GRANT só para `service_role`. Sem policy ALL (o teste 0150 reprova policy
 * ALL só-tenancy em tabela nova — aqui nem tenancy há para declarar).
 */
const TABELA = "public.fralib_usuarios_espelho";

describe("espelho de usuários da FraLib: só o servidor passa", () => {
  it("a tabela existe, com a chave no telefone canônico", () => {
    expect(
      sql(
        `select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'fralib_usuarios_espelho' and column_name in ('telefone_normalizado', 'tenant_id', 'status', 'atualizado_em')`,
      ),
    ).toBe("4");
    expect(
      sql(
        `select count(*) from pg_constraint where conrelid = '${TABELA}'::regclass and contype = 'p'`,
      ),
    ).toBe("1");
  });

  it("RLS ligada, sem policy — ninguém chega pelo PostgREST", () => {
    expect(
      sql(`select relrowsecurity from pg_class where oid = '${TABELA}'::regclass`),
    ).toBe("t");
    expect(
      sql(
        `select count(*) from pg_policies where schemaname = 'public' and tablename = 'fralib_usuarios_espelho'`,
      ),
    ).toBe("0");
  });

  it("anon e authenticated ficam SEM privilégio em nenhum verbo, service_role fica com os quatro", () => {
    expect(
      sql(
        `select bool_and(not has_table_privilege(r, '${TABELA}', o)) from unnest(array['anon','authenticated']) r cross join unnest(array['SELECT','INSERT','UPDATE','DELETE']) o`,
      ),
    ).toBe("t");
    expect(
      sql(
        `select bool_and(has_table_privilege('service_role', '${TABELA}', o)) from unnest(array['SELECT','INSERT','UPDATE','DELETE']) o`,
      ),
    ).toBe("t");
  });

  it("authenticated JWT também é recusado na leitura", () => {
    expect(() =>
      countAs(GOV_AGENT_A, `select count(*) from ${TABELA};`),
    ).toThrow();
  });
});
