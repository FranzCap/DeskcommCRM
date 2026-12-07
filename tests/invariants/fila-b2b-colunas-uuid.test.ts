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
 * `conversation_id`, `contact_id`, `agent_id`) para uuid; a migration 9529
 * converte a 5ª (`lead_id`), que o FIX.md da 9523 afirmou ser "texto de
 * verdade" — no contexto do script `ops:sem-whatsapp`
 * (`scripts/varredura-numero-sem-whatsapp.ts`, linha 66: `lead_id = l.id`
 * contra `crm_leads.id` uuid) o valor guardado é uuid, e o Postgres recusa
 * a query no planejamento (`operator does not exist: text = uuid`). O
 * apêndice do baseline faz o mesmo no caminho de instalação. Este teste
 * roda sobre o baseline, então é o apêndice que ele prova — e o invariante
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
// Os lead_ids da fixture SÃO uuids de crm_leads (migration 9529): antes
// eram texto ('lead-reserva-9523'), e o cast da 9529 recusaria o seed.
const LEAD_RESERVA = "71000000-0000-4000-8000-00000000007c";
const LEAD_ABORDAGEM = "71000000-0000-4000-8000-00000000007d";
const PIPELINE = "71000000-0000-4000-8000-00000000007e";
const STAGE = "71000000-0000-4000-8000-00000000007f";
const MENSAGEM_SEM_WHATSAPP = "71000000-0000-4000-8000-000000000080";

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
   ORDER BY q.priority DESC, q.created_at ASC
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

// Texto VERBATIM da varredura sem-whatsapp
// (scripts/varredura-numero-sem-whatsapp.ts, SQL_AFETADOS), com $1/$2/$3
// substituídos pelos literais da org, dos 90 dias (default) e do limite.
// O join que a 9529 conserta é o LATERAL q: `lead_id = l.id` contra
// `crm_leads.id` (uuid). Sem a conversão o Postgres recusa o planejamento
// com `operator does not exist: text = uuid` — e o `pnpm ops:sem-whatsapp`
// não lista ninguém.
const SEM_WHATSAPP_SQL = `
  SELECT m.id AS message_id, m.organization_id, m.created_at,
         c.display_name AS contato,
         l.id AS crm_lead_id, l.title AS lead, l.external_id AS fralib_external_id,
         q.id AS queue_item_id, q.status AS queue_status, q.origin AS queue_origin
    FROM public.messages m
    LEFT JOIN public.contacts c
      ON c.id = m.contact_id AND c.organization_id = m.organization_id
    LEFT JOIN LATERAL (
      SELECT id, title, external_id FROM public.crm_leads
       WHERE organization_id = m.organization_id AND contact_id = m.contact_id
       ORDER BY updated_at DESC LIMIT 1
    ) l ON true
    LEFT JOIN LATERAL (
      SELECT id, status, origin FROM public.prospecting_queue_items
       WHERE organization_id = m.organization_id AND lead_id = l.id
       ORDER BY created_at DESC LIMIT 1
    ) q ON true
   WHERE m.error_code = 'numero_sem_whatsapp'
     AND ('${ORG}'::uuid IS NULL OR m.organization_id = '${ORG}')
     AND m.created_at >= now() - ('90' || ' days')::interval
   ORDER BY m.created_at DESC
   LIMIT 200`;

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

    INSERT INTO public.prospecting_queue_items
      (id, organization_id, tenant_id, lead_id, origin, finalidade, priority, status,
       campaign_id, channel_session_id, agent_id, contact_id, conversation_id,
       legal_basis_id, idempotency_key)
    VALUES ('${ITEM_RESERVA}', '${ORG}', 2, '${LEAD_RESERVA}', 'site_gerado', 'abordagem_inicial', 10, 'pending',
            '${CAMPANHA}', '${SESSAO}', '${AGENTE}', '${CONTATO}', '${CONVERSA_RESERVA}',
            '${BASE_LEGAL}', 'fila-b2b-uuid-9523-reserva')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.prospecting_queue_items
      (id, organization_id, tenant_id, lead_id, origin, finalidade, priority, status,
       campaign_id, channel_session_id, agent_id, contact_id, conversation_id,
       legal_basis_id, idempotency_key, sent_at)
    VALUES ('${ITEM_ABORDAGEM}', '${ORG}', 2, '${LEAD_ABORDAGEM}', 'site_gerado', 'abordagem_inicial', 10, 'sent',
            '${CAMPANHA}', '${SESSAO}', '${AGENTE}', '${CONTATO_ABORDAGEM}', '${CONVERSA_ABORDAGEM}',
            '${BASE_LEGAL}', 'fila-b2b-uuid-9523-abordagem', now() - interval '3 days')
    ON CONFLICT (id) DO NOTHING;

    -- Semente da varredura sem-whatsapp (migration 9529): o lead do CRM é o
    -- MESMO uuid do lead_id do item da abordagem — é esse vínculo que a
    -- query do script exercita (lead_id = l.id). A mensagem falhada por
    -- numero_sem_whatsapp é do contato da abordagem, na conversa dela.
    INSERT INTO public.crm_pipelines (id, organization_id, name, slug)
    VALUES ('${PIPELINE}', '${ORG}', 'Pipeline Fila UUID 9529', 'fila-uuid-9529')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.crm_stages (id, organization_id, pipeline_id, name, slug, position)
    VALUES ('${STAGE}', '${ORG}', '${PIPELINE}', 'Etapa Fila UUID 9529', 'fila-uuid-9529', 1000)
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.crm_leads (id, organization_id, pipeline_id, stage_id, contact_id, title, external_id)
    VALUES ('${LEAD_ABORDAGEM}', '${ORG}', '${PIPELINE}', '${STAGE}', '${CONTATO_ABORDAGEM}', 'Lead Abordagem 9529', 'fralib_lead_${LEAD_ABORDAGEM}')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.messages (id, organization_id, conversation_id, channel_session_id, contact_id, type, direction, status, error_code, body)
    VALUES ('${MENSAGEM_SEM_WHATSAPP}', '${ORG}', '${CONVERSA_ABORDAGEM}', '${SESSAO}', '${CONTATO_ABORDAGEM}', 'text', 'outbound', 'failed', 'numero_sem_whatsapp', 'mensagem de teste sem-whatsapp 9529')
    ON CONFLICT (id) DO NOTHING;
  `);
});

describe("fila B2B: as colunas de id são uuid, não text (migrations 9523 e 9529)", () => {
  it("as 5 colunas são uuid no schema que o self-hoster aplica", () => {
    const tipos = sql(`
      SELECT column_name || '=' || data_type
        FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'prospecting_queue_items'
         AND column_name IN ('channel_session_id', 'conversation_id', 'contact_id', 'agent_id', 'lead_id')
       ORDER BY column_name;
    `);
    const linhas = tipos.split("\n").filter(Boolean);
    expect(linhas).toHaveLength(5);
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

  it("a varredura sem-whatsapp planeja e executa — e acha o lead da abordagem", () => {
    const saida = sql(`${SEM_WHATSAPP_SQL};`);
    const linhas = saida.split("\n").filter(Boolean);
    expect(
      linhas,
      `a varredura sem-whatsapp não devolveu a mensagem falhada — o join lead_id = l.id recusou ou o vínculo lead/item quebrou: ${saida}`,
    ).toHaveLength(1);
    const campos = linhas[0]?.split("|") ?? [];
    expect(campos[0]).toBe(MENSAGEM_SEM_WHATSAPP);
    expect(campos[4]).toBe(LEAD_ABORDAGEM);
    expect(campos[7]).toBe(ITEM_ABORDAGEM);
    expect(campos[8]).toBe("sent");
    expect(campos[9]).toBe("site_gerado");
  });
});
