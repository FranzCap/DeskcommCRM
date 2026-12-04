import { describe, expect, it } from "vitest";

import { countAs, GOV_AGENT_A, GOV_ORG, sql } from "./gov-helpers";

/**
 * `fralib_tenant_settings` (migration 9519, PR #15) é EXCLUSIVA DO SERVIDOR —
 * é a cópia por tenant da config do admin da FraLib, escrita só pelo endpoint
 * de sync autenticado e lida só pelo loader do agente, ambos via service role.
 *
 * ─── Por que este arquivo existe ─────────────────────────────────────────────
 *
 * A tabela nasceu tenant-aware (`organization_id not null`), e a varredura de
 * completude exige prova comportamental para TABELA NOVA — nem TABLES nem
 * "dívida conhecida" resolvem. Ela NÃO entra em TABLES porque o usuário do
 * teste (`agent` da org) não tem SELECT: o controle positivo de lá falharia por
 * ACERTO (é o mesmo motivo de `prospecting_settings` e
 * `automation_rule_contact_claims`).
 *
 * A prova aqui é a de "tabela do servidor": RLS de pé e NENHUM papel de
 * navegador (`anon`/`authenticated`) com privilégio — nem da própria
 * organização. As quatro policies de isolamento (uma por comando — o teste
 * 0150 reprova policy ALL só-tenancy em tabela nova) existem (defesa em
 * profundidade), mas ninguém chega nelas pelo PostgREST: sem GRANT, a
 * leitura é recusada com `permission denied` antes da policy. Quem trafega
 * é o servidor (`service_role`), que é o único que precisa ler e gravar a
 * config do tenant.
 */
const TABELA = "public.fralib_tenant_settings";

describe("config do tenant da FraLib: só o servidor passa", () => {
  it("RLS ligada e as 4 policies de isolamento existem (uma por comando, sem ALL)", () => {
    expect(
      sql(`select relrowsecurity from pg_class where oid = '${TABELA}'::regclass`),
    ).toBe("t");
    expect(
      sql(
        `select count(*) from pg_policies where schemaname = 'public' and tablename = 'fralib_tenant_settings' and policyname in ('tenant_isolation_fralib_tenant_settings_select', 'tenant_isolation_fralib_tenant_settings_insert', 'tenant_isolation_fralib_tenant_settings_update', 'tenant_isolation_fralib_tenant_settings_delete')`,
      ),
    ).toBe("4");
    expect(
      sql(
        `select count(*) from pg_policies where schemaname = 'public' and tablename = 'fralib_tenant_settings' and cmd = 'ALL'`,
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

  it("authenticated JWT da própria org também é recusado (não é só cross-tenant)", () => {
    expect(() =>
      countAs(
        GOV_AGENT_A,
        `select count(*) from ${TABELA} where organization_id = '${GOV_ORG}';`,
      ),
    ).toThrow();
  });
});
