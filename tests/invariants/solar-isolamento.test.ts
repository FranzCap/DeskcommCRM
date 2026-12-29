import { beforeAll, describe, expect, it } from "vitest";

import { countAs, sql, writeCountAs } from "./gov-helpers";

/**
 * AS SEIS TABELAS DO PAINEL SOLAR (migration 9533) — isolamento entre
 * organizações, provado por JWT de verdade (`set role authenticated` +
 * `request.jwt.claims`), não por catálogo. A varredura
 * `rls-completude-varredura.test.ts` aponta para cá em `PROVA_PROPRIA`.
 *
 * O usuário semeado é `manager` nos dois lados: acessos externos e registros
 * exigem manager na policy, e o controle positivo precisa passar pelo papel
 * mais alto que a tela usa — senão o zero do vizinho passaria por acerto.
 * A senha cifrada de `solar_acessos_externos` também é medida: nem o manager
 * da própria organização lê `senha_encrypted` (grant por coluna).
 */

const ORG_A = "95339533-0000-4000-8000-00000000000a";
const ORG_B = "95339533-0000-4000-8000-00000000000b";
const GERENTE_A = "95339533-1111-4000-8000-00000000000a";
const GERENTE_B = "95339533-1111-4000-8000-00000000000b";
const ACESSO_A = "95339533-2222-4000-8000-00000000000a";
const ACESSO_B = "95339533-2222-4000-8000-00000000000b";
const FIN_A = "95339533-3333-4000-8000-00000000000a";
const FIN_B = "95339533-3333-4000-8000-00000000000b";

const TABELAS = [
  "solar_decisoes",
  "solar_operacao_mensagens",
  "solar_acessos_externos",
  "solar_acessos_externos_registros",
  "solar_financiamentos",
  "solar_financiamentos_eventos",
] as const;

beforeAll(() => {
  sql(`
    insert into auth.users (id, email) values
      ('${GERENTE_A}', 'solar-9533-a@invariant.test'),
      ('${GERENTE_B}', 'solar-9533-b@invariant.test')
      on conflict do nothing;
    insert into public.organizations (id, slug, legal_name, display_name) values
      ('${ORG_A}', 'solar-9533-a', 'Solar 9533 A', 'Solar A'),
      ('${ORG_B}', 'solar-9533-b', 'Solar 9533 B', 'Solar B')
      on conflict (id) do nothing;
    insert into public.user_organizations (user_id, organization_id, role, accepted_at) values
      ('${GERENTE_A}', '${ORG_A}', 'manager', now()),
      ('${GERENTE_B}', '${ORG_B}', 'manager', now())
      on conflict do nothing;
    insert into public.solar_decisoes (organization_id, tipo, titulo)
    select v.org, 'outro', 'decisão de prova'
      from (values ('${ORG_A}'::uuid), ('${ORG_B}'::uuid)) as v(org)
     where not exists (select 1 from public.solar_decisoes d where d.organization_id = v.org);
    insert into public.solar_operacao_mensagens (organization_id, autor_kind, corpo)
    select v.org, 'empresa', 'mensagem de prova'
      from (values ('${ORG_A}'::uuid), ('${ORG_B}'::uuid)) as v(org)
     where not exists (select 1 from public.solar_operacao_mensagens m where m.organization_id = v.org);
    insert into public.solar_acessos_externos (id, organization_id, sistema, usuario, senha_encrypted)
    values
      ('${ACESSO_A}', '${ORG_A}', 'isales', 'operacao-a', '\\x01'::bytea),
      ('${ACESSO_B}', '${ORG_B}', 'isales', 'operacao-b', '\\x02'::bytea)
      on conflict (id) do nothing;
    insert into public.solar_acessos_externos_registros (organization_id, acesso_id, quem_kind, o_que)
    select v.org, v.acesso, 'operacao', 'cadastrou'
      from (values ('${ORG_A}'::uuid, '${ACESSO_A}'::uuid), ('${ORG_B}'::uuid, '${ACESSO_B}'::uuid)) as v(org, acesso)
     where not exists (select 1 from public.solar_acessos_externos_registros r where r.organization_id = v.org);
    insert into public.solar_financiamentos (id, organization_id, portal)
    values
      ('${FIN_A}', '${ORG_A}', 'portal-a'),
      ('${FIN_B}', '${ORG_B}', 'portal-b')
      on conflict (id) do nothing;
    insert into public.solar_financiamentos_eventos (organization_id, financiamento_id, status_novo)
    select v.org, v.fin, 'a_subir'
      from (values ('${ORG_A}'::uuid, '${FIN_A}'::uuid), ('${ORG_B}'::uuid, '${FIN_B}'::uuid)) as v(org, fin)
     where not exists (select 1 from public.solar_financiamentos_eventos e where e.organization_id = v.org);
  `);
});

describe("tabelas solares — isolamento entre organizações", () => {
  it.each(TABELAS)("%s: o gerente lê a própria organização e ZERO da vizinha", (tabela) => {
    for (const [usuario, propria, vizinha] of [
      [GERENTE_A, ORG_A, ORG_B],
      [GERENTE_B, ORG_B, ORG_A],
    ] as const) {
      expect(
        countAs(usuario, `select count(*) from public.${tabela} where organization_id = '${propria}';`),
      ).toBeGreaterThan(0);
      expect(
        countAs(usuario, `select count(*) from public.${tabela} where organization_id = '${vizinha}';`),
      ).toBe(0);
      // Sem filtro, como um cliente do PostgREST pediria a tabela toda.
      expect(countAs(usuario, `select count(*) from public.${tabela};`)).toBe(
        countAs(usuario, `select count(*) from public.${tabela} where organization_id = '${propria}';`),
      );
    }
  });

  it("a senha cifrada não sai nem para o gerente da própria organização", () => {
    expect(() =>
      countAs(GERENTE_A, "select count(senha_encrypted) from public.solar_acessos_externos;"),
    ).toThrow();
  });

  it("escrita na organização vizinha é recusada pela RLS", () => {
    expect(
      writeCountAs(
        GERENTE_A,
        `insert into public.solar_decisoes (organization_id, tipo, titulo) values ('${ORG_B}', 'outro', 'forjada')`,
      ),
    ).toBe(0);
    expect(
      writeCountAs(
        GERENTE_A,
        `update public.solar_financiamentos set status = 'aprovado' where organization_id = '${ORG_B}'`,
      ),
    ).toBe(0);
  });
});
