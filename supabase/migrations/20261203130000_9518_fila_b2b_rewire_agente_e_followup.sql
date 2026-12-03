-- manifest: Rewire do disparo da Fila B2B: (1) coluna finalidade em prospecting_queue_items (abordagem_inicial/followup) para o follow-up de 2 dias; (2) correção dos itens hunter_b2b que carregam o agent_id do SDR (22222222) para o B2B (b2b00000) — sem ela, os primeiros envios hunter sairiam como SDR e a resposta voltaria para o agente errado.

ALTER TABLE public.prospecting_queue_items
  ADD COLUMN IF NOT EXISTS finalidade text NOT NULL DEFAULT 'abordagem_inicial';

ALTER TABLE public.prospecting_queue_items
  DROP CONSTRAINT IF EXISTS prospecting_queue_items_finalidade_check;
ALTER TABLE public.prospecting_queue_items
  ADD CONSTRAINT prospecting_queue_items_finalidade_check
    CHECK (finalidade IN ('abordagem_inicial', 'followup'));

-- Os itens hunter já enfileirados carregam o agente errado (SDR); o rewire
-- deriva o agente da origem no envio, mas o dado precisa estar certo para a
-- leitura do degrau de origem e para a auditoria. Só pending/reserved: o que
-- já foi enviado, falhou ou foi cancelado é histórico e não se reescreve.
UPDATE public.prospecting_queue_items
   SET agent_id = 'b2b00000-0000-4000-a000-000000000001',
       updated_at = now()
 WHERE origin = 'hunter_b2b'
   AND agent_id = '22222222-2222-4222-2222-222222222222'
   AND status IN ('pending', 'reserved');
