-- manifest: backfill do carimbo de pertencimento (ai_authorized_at) para contatos já abordados pela fila B2B sem carimbo
-- ---------------------------------------------------------------------------
-- 9530: A fila única abordava sem carimbar `contacts.ai_authorized_at` (o
-- worker clássico carimba; o tick da fila, não). Em canal allowlist/
-- pertencimento (número compartilhado), a resposta do lead caía em
-- `sem_autorizacao` no drain e ninguém respondia — medido em produção
-- 2026-12-15 (The Vidros, tenant 6: abordada 12:57, respondeu 12:59,
-- silêncio). O tick passa a carimbar antes do envio; esta migration cura
-- quem já foi abordado: contato com item `sent` na fila e sem carimbo
-- ganha o carimbo da campanha do envio mais recente.
--
-- Respeita a marca permanente: `ai_opt_out = true` nunca é carimbado.
-- Idempotente: só toca quem está sem carimbo.
UPDATE public.contacts ct
   SET ai_authorized_at = envio.sent_at,
       ai_authorized_reason = 'campanha:' || envio.campaign_id::text,
       updated_at = now()
  FROM (
    SELECT DISTINCT ON (q.organization_id, q.contact_id)
           q.organization_id, q.contact_id, q.campaign_id, q.sent_at
      FROM public.prospecting_queue_items q
     WHERE q.status = 'sent'
       AND q.contact_id IS NOT NULL
       AND q.campaign_id IS NOT NULL
     ORDER BY q.organization_id, q.contact_id, q.sent_at DESC
  ) envio
 WHERE ct.organization_id = envio.organization_id
   AND ct.id = envio.contact_id
   AND ct.ai_authorized_at IS NULL
   AND ct.ai_opt_out = false;
