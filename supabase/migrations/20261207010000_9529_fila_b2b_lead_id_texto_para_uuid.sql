-- manifest: varredura sem-whatsapp falha com `operator does not exist: text = uuid` — prospecting_queue_items.lead_id nasceu text na 9514 e o join com crm_leads.id (uuid) em scripts/varredura-numero-sem-whatsapp.ts (linha 66) recusa a query no planejamento
-- =============================================================================
-- Migration 9529: Fila B2B — lead_id em texto vira uuid
-- =============================================================================
--
-- `prospecting_queue_items.lead_id` nasceu `text` na migration 9514,
-- enquanto `crm_leads.id` é `uuid`. O join da varredura sem-whatsapp
-- (`scripts/varredura-numero-sem-whatsapp.ts`, linha 66 —
-- `WHERE organization_id = m.organization_id AND lead_id = l.id`) compara
-- `text = uuid` e o Postgres recusa a query no planejamento: o
-- `pnpm ops:sem-whatsapp` não lista ninguém. É o mesmo defeito da migration
-- 9523, uma coluna depois — o FIX.md da 9523 afirmou que `lead_id` era
-- "texto de verdade (não-uuid)", o que está errado no contexto deste script:
-- o valor guardado é o uuid do `crm_leads`.
--
-- Pré-checagem ao vivo antes de escrever (07/dez/2026 ~01:15, só leitura,
-- produção): 513 itens, 512 com `lead_id` em formato uuid, 510 deles casando
-- com uma linha de `crm_leads`. Os 2 órfãos (uuid válido sem `crm_leads`)
-- convertem sem problema — só não casam no join, como antes.
--
-- O único valor não-uuid é `canary-4192049684`: sonda sintética externa
-- (org 92049684-0000-4000-8000-000000000001, status failed, 01/dez/2026),
-- sem lead em `crm_leads`, e nenhum código do repo escreve esse formato.
-- A migration apaga SÓ essa linha, pelo valor exato + org exata, antes do
-- cast — o cast puro falharia no deploy. Qualquer OUTRO valor não-uuid
-- continua falhando o cast (fail-closed), em vez de apagar dado real.
-- A guarda `data_type <> 'uuid'` envolve o DELETE e o ALTER: na reaplicação
-- (coluna já uuid) o bloco inteiro é no-op — o DELETE fora da guarda
-- compararia texto com coluna uuid e quebraria a idempotência.
--
-- `prospecting_legal_bases.lead_id` continua text: é outra tabela, nada faz
-- join dela com coluna uuid; o enqueue escreve o mesmo leadId nas duas
-- (texto lá, uuid aqui) e o driver faz o cast do parâmetro, como já acontece
-- com as 4 colunas da 9523.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'prospecting_queue_items'
      AND column_name = 'lead_id'
      AND data_type <> 'uuid'
  ) THEN
    DELETE FROM public.prospecting_queue_items
     WHERE lead_id = 'canary-4192049684'
       AND organization_id = '92049684-0000-4000-8000-000000000001';

    ALTER TABLE public.prospecting_queue_items
      ALTER COLUMN lead_id TYPE uuid USING lead_id::uuid;
  END IF;
END $$;
