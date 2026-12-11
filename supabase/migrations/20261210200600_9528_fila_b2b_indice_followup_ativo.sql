-- manifest: índice parcial para o dedup estendido da fila única (item 3): a varredura de silêncio lê follow-ups ativos na fila por (org, contato) sem varrer a tabela.
-- =============================================================================
-- Migration 9528: índice de follow-up ativo na fila (fila única, item 3)
-- =============================================================================
--
-- A varredura de silêncio (`loadContatosComFollowupNaFila`, em
-- `lib/followup/silence-sweep.ts`) lê `prospecting_queue_items` por
-- (organization_id, contact_id) com finalidade='followup' e status
-- pending/reserved — sem índice, cada varredura varre a tabela inteira. O
-- índice parcial cobre exatamente essa leitura; itens `sent`/`failed`/
-- `cancelled` ficam fora dele. O dedup do enqueue continua usando o índice
-- de despacho e o dedupe por (org, lead, campanha, contato).
CREATE INDEX IF NOT EXISTS idx_prospecting_queue_items_followup_ativo
  ON public.prospecting_queue_items (organization_id, contact_id, status)
  WHERE finalidade = 'followup' AND status IN ('pending', 'reserved');
