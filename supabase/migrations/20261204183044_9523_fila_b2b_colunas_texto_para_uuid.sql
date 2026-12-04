-- manifest: fila B2B parada por `operator does not exist: uuid = text` — channel_session_id, conversation_id, contact_id e agent_id de prospecting_queue_items nasceram text na 9514 e os joins com channel_sessions/conversations (uuid) recusam a query no planejamento; o tick morre em silêncio no catch do worker e nenhum envio sai
-- =============================================================================
-- Migration 9523: Fila B2B — colunas de id em texto viram uuid
-- =============================================================================
--
-- `prospecting_queue_items.channel_session_id` e `.conversation_id` nasceram
-- `text` na migration 9514, enquanto `channel_sessions.id` e
-- `conversations.id` são `uuid`. Os dois joins de
-- `lib/prospecting/fila-b2b-store.ts` — `reservarProximoItemFilaB2B`
-- (`LEFT JOIN channel_sessions s ON s.id = q.channel_session_id`) e
-- `varrerFollowUpsVencidosFilaB2B`
-- (`JOIN conversations c ON c.id = q.conversation_id`) — comparam `uuid =
-- text` e o Postgres recusa a query no planejamento. O erro é engolido pelo
-- catch de `lib/prospecting/worker.ts` e vira só um warn: a fila para em
-- silêncio. Entrou na PR #20 e na PR #25; nenhum envio sai desde o deploy da
-- PR #25 (16:30 de 04/dez/2026). A PR #23 é inocente.
--
-- `contact_id` e `agent_id` tinham o mesmo defeito latente (texto guardando
-- uuid de `contacts.id` e `ai_agents.id`); viram uuid junto. Conferido em
-- produção antes de escrever: 285 itens, 0 valores inválidos nas 4 colunas
-- (04/dez/2026 18:24). O `USING ...::uuid` falha se algum valor não for uuid
-- — é o comportamento certo (falhar em vez de perder dado). A guarda
-- `data_type <> 'uuid'` faz a migration reaplicável (idempotente) e no-op
-- onde o baseline já converteu.
--
-- `prospecting_send_batches.channel_session_id` continua text: nada faz join
-- dele com coluna uuid (só `WHERE ... = $parâmetro`, que o Postgres infere),
-- então fica fora desta migration.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'prospecting_queue_items'
      AND column_name = 'channel_session_id'
      AND data_type <> 'uuid'
  ) THEN
    ALTER TABLE public.prospecting_queue_items
      ALTER COLUMN channel_session_id TYPE uuid USING channel_session_id::uuid;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'prospecting_queue_items'
      AND column_name = 'conversation_id'
      AND data_type <> 'uuid'
  ) THEN
    ALTER TABLE public.prospecting_queue_items
      ALTER COLUMN conversation_id TYPE uuid USING conversation_id::uuid;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'prospecting_queue_items'
      AND column_name = 'contact_id'
      AND data_type <> 'uuid'
  ) THEN
    ALTER TABLE public.prospecting_queue_items
      ALTER COLUMN contact_id TYPE uuid USING contact_id::uuid;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'prospecting_queue_items'
      AND column_name = 'agent_id'
      AND data_type <> 'uuid'
  ) THEN
    ALTER TABLE public.prospecting_queue_items
      ALTER COLUMN agent_id TYPE uuid USING agent_id::uuid;
  END IF;
END $$;
