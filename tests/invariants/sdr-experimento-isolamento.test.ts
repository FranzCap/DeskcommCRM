import { beforeAll, describe, expect, it } from "vitest";

import { countAs, sql } from "./gov-helpers";

/**
 * AS TABELAS DO EXPERIMENTO SDR (migration 9532) — exclusivas do servidor:
 * RLS ligada, nenhuma policy, anon/authenticated sem privilégio. A prova é
 * comportamental: o gerente da própria organização, com JWT authenticated,
 * recebe permission denied nas duas tabelas — nem a linha dele sai. A
 * varredura `rls-completude-varredura.test.ts` aponta para cá em
 * `PROVA_PROPRIA`.
 */

const ORG = "95329532-0000-4000-8000-00000000000a";
const GERENTE = "95329532-1111-4000-8000-00000000000a";

beforeAll(() => {
  sql(`
    insert into auth.users (id, email) values
      ('${GERENTE}', 'sdr-9532@invariant.test')
      on conflict do nothing;
    insert into public.organizations (id, slug, legal_name, display_name) values
      ('${ORG}', 'sdr-9532', 'SDR 9532', 'SDR 9532')
      on conflict (id) do nothing;
    insert into public.user_organizations (user_id, organization_id, role, accepted_at) values
      ('${GERENTE}', '${ORG}', 'manager', now())
      on conflict do nothing;
    insert into public.sdr_experiment_assignments (experiment, organization_id, variant)
    select 'prova-9532', '${ORG}', 'A'
     where not exists (
       select 1 from public.sdr_experiment_assignments
        where organization_id = '${ORG}' and experiment = 'prova-9532'
     );
    insert into public.sdr_experiment_events (experiment, organization_id, variant, event_type)
    select 'prova-9532', '${ORG}', 'A', 'prova'
     where not exists (
       select 1 from public.sdr_experiment_events
        where organization_id = '${ORG}' and experiment = 'prova-9532'
     );
  `);
});

describe("sdr_experiment_* — só o servidor lê", () => {
  it.each(["sdr_experiment_assignments", "sdr_experiment_events"])(
    "%s: nem o gerente da própria organização lê com JWT authenticated",
    (tabela) => {
      // Controle positivo: a linha existe para o servidor.
      expect(
        sql(`select count(*) from public.${tabela} where organization_id = '${ORG}';`),
      ).not.toBe("0");
      expect(() => countAs(GERENTE, `select count(*) from public.${tabela};`)).toThrow();
    },
  );
});
