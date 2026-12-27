-- manifest: fila única (PR 4, Opção B) — o item da fila B2B passa a carregar o texto fixo do nó action/text do fluxo e o vínculo com a inscrição/nó, para o tick enviar sem gerar via agente e devolver o desfecho à inscrição.
-- =============================================================================
-- Migration 9529: texto fixo e vínculo do fluxo no item da fila B2B
-- =============================================================================
--
-- Regra do dono: follow-up não tem fila própria. O toque de texto fixo do
-- fluxo nasce em prospecting_queue_items (finalidade='followup') — mesma
-- fila, mesmo teto, mesmo ritmo, mesmo registro que a abordagem.
--
-- - texto_fixo: corpo autoral do nó; NULL = item normal (texto gerado pelo
--   agente na hora). Não reusa `indicacao` (contexto do indicado).
-- - followup_enrollment_id / followup_node_id: vínculo para o tick chamar
--   completeTurnForEnrollment (sent/deferred/skipped). FK com ON DELETE SET
--   NULL: o item sobrevive se a inscrição sumir; sem vínculo, o envio segue
--   e nenhum retorno é tentado.
ALTER TABLE public.prospecting_queue_items
  ADD COLUMN IF NOT EXISTS texto_fixo text NULL,
  ADD COLUMN IF NOT EXISTS followup_enrollment_id uuid NULL
    REFERENCES public.followup_enrollments(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS followup_node_id text NULL;

-- A ponte lê o item ativo da inscrição (retry/dedup) e o tick devolve o
-- desfecho por este vínculo; índice parcial só para itens vinculados vivos.
CREATE INDEX IF NOT EXISTS idx_prospecting_queue_items_followup_enrollment
  ON public.prospecting_queue_items (followup_enrollment_id, status)
  WHERE followup_enrollment_id IS NOT NULL AND status IN ('pending', 'reserved');
