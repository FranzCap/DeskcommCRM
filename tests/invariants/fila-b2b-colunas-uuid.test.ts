/**
 * A FILA B2B PAROU POR `operator does not exist: uuid = text` — E ISSO SE MEDE.
 *
 * `prospecting_queue_items.channel_session_id` e `.conversation_id` nasceram
 * `text` na migration 9514, enquanto `channel_sessions.id` e
 * `conversations.id` são `uuid`. Os dois joins de
 * `lib/prospecting/fila-b2b-store.ts` — a reserva (`reservarProximoItemFilaB2B`)
 * e a varredura de follow-up (`varrerFollowUpsVencidosFilaB2B`) — comparam
 * `uuid = text` e o Postgres recusa a query NO PLANEJAMENTO. O erro é engolido
 * pelo catch de `lib/prospecting/worker.ts` e vira só um warn: o tick inteiro
 * morre e nenhum envio sai — a fila parou em silêncio desde o deploy da PR #25
 * (16:30 de 04/dez/2026), sem nada no log além do warn.
 *
 * Os testes unitários da fila não pegaram isso porque usam um dublê de
 * `pg.Pool` que não valida SQL: nem o tipo das colunas, nem o planejamento do
 * join. Este arquivo é a camada que o dublê não alcança: as DUAS queries,
 * com o texto VERBATIM do código, contra o schema do `baseline.sql` que o
 * self-hoster aplica, com linhas presentes (sessão WORKING de verdade,
 * conversa de verdade). Se as colunas voltarem a ser text, o Postgres recusa
 * o planejamento aqui — e o teste diz qual query.
 *
 * A migration 9523 converte as 4 colunas (`channel_session_id`,
 * `conversation_id`, `contact_id`, `agent_id`) para uuid; o apêndice do
 * baseline faz o mesmo no caminho de instalação. Este teste roda sobre o
 * baseline, então é o apêndice que ele prova — e o invariante
 * `baseline-e-cadeia-chegam-ao-mesmo-schema` prova que a migration chega ao
 * mesmo lugar.
 */
import { beforeAll, describe, expect, it } from "vitest";

import { sql } from "./psql-transporte";

const ORG = "71000000-0000-4000-8000-000000000071";
const CAMPANHA = "71000000-0000-4000-8000-000000000072";
const SESSAO = "71000000-0000-4000-8000-000000000073";
const BASE_LEGAL = "71000000-0000-4000-8000-000000000074";
const CONTATO = "71000000-0000-4000-8000-000000000075";
const CONTATO_ABORDAGEM = "71000000-0000-4000-8000-00000000007b";
const AGENTE = "71000000-0000-4000-8000-000000000076";
const CONVERSA_RESERVA = "71000000-0000-4000-8000-000000000077";
const CONVERSA_ABORDAGEM = "71000000-0000-4000-8000-000000000078";
const ITEM_RESERVA = "71000000-0000-4000-8000-000000000079";
const ITEM_ABORDAGEM = "71000000-0000-4000-8000-00000000007a";
const CONTATO_HOJE = "71000000-0000-4000-8000-00000000007c";
const CONTATO_ONTEM = "71000000-0000-4000-8000-00000000007d";
const CONVERSA_HOJE = "71000000-0000-4000-8000-00000000007e";
const CONVERSA_ONTEM = "71000000-0000-4000-8000-00000000007f";
const ITEM_ABORDAGEM_HOJE = "71000000-0000-4000-8000-000000000080";
const ITEM_ABORDAGEM_ONTEM = "71000000-0000-4000-8000-000000000081";
const ITEM_FOLLOWUP_HOJE = "71000000-0000-4000-8000-000000000082";
const ITEM_FOLLOWUP_ONTEM = "71000000-0000-4000-8000-000000000083";

// Texto VERBATIM de `reservarProximoItemFilaB2B`
// (lib/prospecting/fila-b2b-store.ts), com $1 substituído pelo literal da org.
const RESERVA_SQL = `
WITH candidate AS (
   SELECT q.id, b.reference AS reference
   FROM public.prospecting_queue_items q
   JOIN public.prospecting_legal_bases b ON b.id = q.legal_basis_id
   LEFT JOIN public.prospecting_campaigns c
     ON c.id = q.campaign_id AND c.organization_id = q.organization_id
   LEFT JOIN public.channel_sessions s
     ON s.id = q.channel_session_id AND s.organization_id = q.organization_id
     AND s.archived_at IS NULL
   WHERE q.organization_id = '${ORG}'
     AND q.status = 'pending'
     AND q.external_id IS NULL
     AND b.revoked_at IS NULL
     AND (q.next_send_at IS NULL OR q.next_send_at <= now())
     AND (c.id IS NULL OR c.status = 'running')
     AND (s.id IS NULL OR s.status = 'WORKING')
     -- NUNCA OS DOIS NO MESMO DIA (fila única, item 3): se o contato já
     -- recebeu o OUTRO tipo hoje (abordagem ou follow-up), o item fica para
     -- amanhã — sem reservar à toa (não queima attempts). O corte de dia
     -- é o mesmo de tetoDiarioAtingido (America/Sao_Paulo).
     AND NOT EXISTS (
       SELECT 1 FROM public.prospecting_queue_items outro
        WHERE outro.organization_id = q.organization_id
          AND outro.contact_id = q.contact_id
          AND outro.id <> q.id
          AND outro.status = 'sent'
          AND outro.finalidade <> q.finalidade
          AND outro.sent_at >= ((now() AT TIME ZONE 'America/Sao_Paulo')::date)::timestamp
                               AT TIME ZONE 'America/Sao_Paulo'
     )
   -- PRIORIDADE É DOS NOVOS (dono, 14/dez/2026): abordagem inicial
   -- sai ANTES do follow-up. O bônus +100 do follow-up (item 3 da fila
   -- única) fazia o follow-up comer o teto diário inteiro e a
   -- abordagem de site novo morrer de fome — medido: dia só de
   -- follow-up com dezenas de abordagens vencidas esperando. Dentro
   -- de cada finalidade, prioridade e antiguidade mandam como antes.
   ORDER BY (q.finalidade = 'followup') ASC, q.priority DESC, q.created_at ASC
   FOR UPDATE OF q SKIP LOCKED
   LIMIT 1
 )
 UPDATE public.prospecting_queue_items q
 SET status = 'reserved',
     reserved_at = now(),
     attempts = q.attempts + 1,
     updated_at = now()
 FROM candidate c
 WHERE q.id = c.id
 RETURNING q.id, q.organization_id, q.tenant_id, q.lead_id, q.origin, q.finalidade, q.priority,
           q.campaign_id, q.channel_session_id, q.agent_id, q.contact_id,
           q.conversation_id, q.site_url, q.external_id, c.reference, q.attempts`;

// Texto VERBATIM de `varrerFollowUpsVencidosFilaB2B`
// (lib/prospecting/fila-b2b-store.ts), com $1/$2/$3 substituídos pelos
// literais da org, dos 2 dias (`DIAS_ENTRE_ABORDAGEM_E_FOLLOWUP`) e do limite.
const VARREDURA_SQL = `
SELECT q.id, q.organization_id, q.tenant_id, q.lead_id, q.origin,
       q.finalidade, q.priority, q.status, q.campaign_id,
       q.channel_session_id, q.agent_id, q.contact_id,
       q.conversation_id, q.site_url, q.external_id, q.attempts,
       q.sent_at, b.reference AS reference
  FROM public.prospecting_queue_items q
  JOIN public.prospecting_legal_bases b ON b.id = q.legal_basis_id
  JOIN public.conversations c
    ON c.id = q.conversation_id AND c.organization_id = q.organization_id
 WHERE q.organization_id = '${ORG}'
   AND q.finalidade = 'abordagem_inicial'
   AND q.status = 'sent'
   AND q.sent_at <= now() - interval '1 day' * 2
   AND NOT EXISTS (
     SELECT 1 FROM public.prospecting_queue_items f
      WHERE f.organization_id = q.organization_id
        AND f.lead_id = q.lead_id
        AND f.campaign_id IS NOT DISTINCT FROM q.campaign_id
        AND f.finalidade = 'followup'
   )
   AND c.last_outbound_at IS NOT NULL
   AND c.last_inbound_at IS NULL
   AND c.assigned_to_user_id IS NULL
   AND c.status NOT IN ('closed', 'resolved', 'archived', 'claimed')
   AND (c.bot_silenced_until IS NULL OR c.bot_silenced_until < now())
 ORDER BY q.sent_at ASC
 LIMIT 20`;

beforeAll(() => {
  sql(`
    INSERT INTO public.organizations (id, slug, legal_name, display_name)
    VALUES ('${ORG}', 'fila-b2b-uuid-9523', 'Fila UUID 9523 LTDA', 'Fila UUID 9523')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.channel_sessions (id, organization_id, waha_session_name, webhook_secret_encrypted, status)
    VALUES ('${SESSAO}', '${ORG}', 'fila-b2b-uuid-9523', decode('00112233445566778899aabbccddeeff', 'hex'), 'WORKING')
    ON CONFLICT (id) DO NOTHING;

    -- A constraint prospecting_campaigns_running_tem_canal exige canal para
    -- campanha running (status <> 'running' OR channel_session_id IS NOT NULL):
    -- a campanha da fixture leva o canal da sessão semeada logo acima.
    INSERT INTO public.prospecting_campaigns (id, organization_id, request_id, name, search, status, channel_session_id)
    VALUES ('${CAMPANHA}', '${ORG}', '${CAMPANHA}', 'Fila UUID 9523', '{}'::jsonb, 'running', '${SESSAO}')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.prospecting_legal_bases (id, organization_id, tenant_id, lead_id, origin, reference)
    VALUES ('${BASE_LEGAL}', '${ORG}', 2, 'lead-fila-uuid-9523', 'site_gerado', 'legitimo_interesse:lead-fila-uuid-9523')
    ON CONFLICT (id) DO NOTHING;

    -- Dois contatos, um por conversa: a constraint
    -- uniq_conversations_1to1_per_contact_session impõe 1 conversa por
    -- (organização, contato, sessão) — a reserva e a abordagem precisam de
    -- conversas distintas e não podem dividir o contato.
    INSERT INTO public.contacts (id, organization_id, name)
    VALUES ('${CONTATO}', '${ORG}', 'Contato Fila UUID 9523 Reserva'),
           ('${CONTATO_ABORDAGEM}', '${ORG}', 'Contato Fila UUID 9523 Abordagem')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.ai_agents (id, organization_id, name, system_prompt)
    VALUES ('${AGENTE}', '${ORG}', 'Agente Fila UUID 9523', 'prompt de teste')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.conversations (id, organization_id, contact_id, channel_session_id, status)
    VALUES ('${CONVERSA_RESERVA}', '${ORG}', '${CONTATO}', '${SESSAO}', 'open')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.conversations (id, organization_id, contact_id, channel_session_id, status, last_outbound_at)
    VALUES ('${CONVERSA_ABORDAGEM}', '${ORG}', '${CONTATO_ABORDAGEM}', '${SESSAO}', 'open', now() - interval '3 days')
    ON CONFLICT (id) DO NOTHING;

    -- Migration 9537: item site_gerado só nasce com o site publicado na
    -- fonte única (site_url do item) — cada seed abaixo carrega o dele.
    INSERT INTO public.prospecting_queue_items
      (id, organization_id, tenant_id, lead_id, origin, finalidade, priority, status,
       campaign_id, channel_session_id, agent_id, contact_id, conversation_id,
       legal_basis_id, idempotency_key, site_url)
    VALUES ('${ITEM_RESERVA}', '${ORG}', 2, 'lead-reserva-9523', 'site_gerado', 'abordagem_inicial', 10, 'pending',
            '${CAMPANHA}', '${SESSAO}', '${AGENTE}', '${CONTATO}', '${CONVERSA_RESERVA}',
            '${BASE_LEGAL}', 'fila-b2b-uuid-9523-reserva', 'https://example.com/site')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.prospecting_queue_items
      (id, organization_id, tenant_id, lead_id, origin, finalidade, priority, status,
       campaign_id, channel_session_id, agent_id, contact_id, conversation_id,
       legal_basis_id, idempotency_key, sent_at, site_url)
    VALUES ('${ITEM_ABORDAGEM}', '${ORG}', 2, 'lead-abordagem-9523', 'site_gerado', 'abordagem_inicial', 10, 'sent',
            '${CAMPANHA}', '${SESSAO}', '${AGENTE}', '${CONTATO_ABORDAGEM}', '${CONVERSA_ABORDAGEM}',
            '${BASE_LEGAL}', 'fila-b2b-uuid-9523-abordagem', now() - interval '3 days', 'https://example.com/site')
    ON CONFLICT (id) DO NOTHING;
  `);
});

describe("fila B2B: as colunas de id são uuid, não text (migration 9523)", () => {
  it("as 4 colunas são uuid no schema que o self-hoster aplica", () => {
    const tipos = sql(`
      SELECT column_name || '=' || data_type
        FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'prospecting_queue_items'
         AND column_name IN ('channel_session_id', 'conversation_id', 'contact_id', 'agent_id')
       ORDER BY column_name;
    `);
    const linhas = tipos.split("\n").filter(Boolean);
    expect(linhas).toHaveLength(4);
    for (const linha of linhas) {
      expect(
        linha,
        `coluna text onde devia ser uuid — o join com a tabela uuid volta a recusar no planejamento: ${linha}`,
      ).toMatch(/=uuid$/);
    }
  });

  it("a reserva planeja e executa com a sessão WORKING de verdade", () => {
    const saida = sql(`${RESERVA_SQL};`);
    // O psql imprime a linha devolvida E a tag `UPDATE 1` — a tag é artefato
    // do cliente, não resultado da query; só as linhas de dados contam.
    const linhas = saida.split("\n").filter((l) => l && !l.startsWith("UPDATE "));
    expect(
      linhas,
      `a reserva não devolveu o item pendente — o join com channel_sessions recusou ou a guarda barrou: ${saida}`,
    ).toHaveLength(1);
    expect(linhas[0]?.split("|")[0]).toBe(ITEM_RESERVA);
    const status = sql(
      `SELECT status FROM public.prospecting_queue_items WHERE id = '${ITEM_RESERVA}';`,
    );
    expect(status).toBe("reserved");
  });

  it("a varredura planeja e executa com a conversa de verdade — e só ela", () => {
    const saida = sql(`${VARREDURA_SQL};`);
    const linhas = saida.split("\n").filter(Boolean);
    expect(
      linhas,
      `a varredura não devolveu a abordagem enviada há 3 dias — o join com conversations recusou ou o filtro barrou: ${saida}`,
    ).toHaveLength(1);
    expect(linhas[0]?.split("|")[0]).toBe(ITEM_ABORDAGEM);
  });

  it("a reserva não pega o follow-up do contato que já recebeu a abordagem HOJE — e pega o de ontem (fila única, item 3)", () => {
    // Dois contatos, cada um com abordagem enviada + follow-up pendente. O
    // de HOJE foi abordado hoje (sent_at = now()); o de ONTEM, ontem. A
    // reserva tem que devolver SÓ o de ontem: o de hoje já recebeu um envio
    // hoje e fica para amanhã. Semeado aqui (não no beforeAll) para não
    // roubar a vez do ITEM_RESERVA no caso da reserva acima.
    sql(`
    INSERT INTO public.contacts (id, organization_id, name)
    VALUES ('${CONTATO_HOJE}', '${ORG}', 'Contato Fila UUID 9523 Hoje'),
           ('${CONTATO_ONTEM}', '${ORG}', 'Contato Fila UUID 9523 Ontem')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.conversations (id, organization_id, contact_id, channel_session_id, status)
    VALUES ('${CONVERSA_HOJE}', '${ORG}', '${CONTATO_HOJE}', '${SESSAO}', 'open'),
           ('${CONVERSA_ONTEM}', '${ORG}', '${CONTATO_ONTEM}', '${SESSAO}', 'open')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.prospecting_queue_items
      (id, organization_id, tenant_id, lead_id, origin, finalidade, priority, status,
       campaign_id, channel_session_id, agent_id, contact_id, conversation_id,
       legal_basis_id, idempotency_key, sent_at, site_url)
    VALUES ('${ITEM_ABORDAGEM_HOJE}', '${ORG}', 2, 'lead-hoje-9523', 'site_gerado', 'abordagem_inicial', 10, 'sent',
            '${CAMPANHA}', '${SESSAO}', '${AGENTE}', '${CONTATO_HOJE}', '${CONVERSA_HOJE}',
            '${BASE_LEGAL}', 'fila-b2b-uuid-9523-abordagem-hoje', now(), 'https://example.com/site'),
           ('${ITEM_ABORDAGEM_ONTEM}', '${ORG}', 2, 'lead-ontem-9523', 'site_gerado', 'abordagem_inicial', 10, 'sent',
            '${CAMPANHA}', '${SESSAO}', '${AGENTE}', '${CONTATO_ONTEM}', '${CONVERSA_ONTEM}',
            '${BASE_LEGAL}', 'fila-b2b-uuid-9523-abordagem-ontem', now() - interval '1 day', 'https://example.com/site')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.prospecting_queue_items
      (id, organization_id, tenant_id, lead_id, origin, finalidade, priority, status,
       campaign_id, channel_session_id, agent_id, contact_id, conversation_id,
       legal_basis_id, idempotency_key, site_url)
    VALUES ('${ITEM_FOLLOWUP_ONTEM}', '${ORG}', 2, 'lead-ontem-9523', 'site_gerado', 'followup', 110, 'pending',
            '${CAMPANHA}', '${SESSAO}', '${AGENTE}', '${CONTATO_ONTEM}', '${CONVERSA_ONTEM}',
            '${BASE_LEGAL}', 'fila-b2b-uuid-9523-followup-ontem', 'https://example.com/site'),
           ('${ITEM_FOLLOWUP_HOJE}', '${ORG}', 2, 'lead-hoje-9523', 'site_gerado', 'followup', 110, 'pending',
            '${CAMPANHA}', '${SESSAO}', '${AGENTE}', '${CONTATO_HOJE}', '${CONVERSA_HOJE}',
            '${BASE_LEGAL}', 'fila-b2b-uuid-9523-followup-hoje', 'https://example.com/site')
    ON CONFLICT (id) DO NOTHING;
    `);

    // 1ª reserva: o de ontem (mesma prioridade, semeado primeiro).
    const primeira = sql(`${RESERVA_SQL};`);
    const linhasPrimeira = primeira.split("\n").filter((l) => l && !l.startsWith("UPDATE "));
    expect(
      linhasPrimeira,
      `a reserva não devolveu o follow-up de ontem — o anti-join do mesmo dia barrou quem não devia: ${primeira}`,
    ).toHaveLength(1);
    expect(linhasPrimeira[0]?.split("|")[0]).toBe(ITEM_FOLLOWUP_ONTEM);

    // 2ª reserva: o de ontem já está reserved; o de hoje continua bloqueado
    // pelo envio de hoje — nada a reservar.
    const segunda = sql(`${RESERVA_SQL};`);
    const linhasSegunda = segunda.split("\n").filter((l) => l && !l.startsWith("UPDATE "));
    expect(
      linhasSegunda,
      `a reserva devolveu o follow-up de hoje — o contato já recebeu a abordagem hoje: ${segunda}`,
    ).toHaveLength(0);
  });
});
