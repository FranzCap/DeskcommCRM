-- manifest: Fila B2B passa a ter só 2 origens (site_gerado e hunter_b2b): remove superadmin_pendente dos CHECKs de origin em prospecting_legal_bases e prospecting_queue_items. Nenhuma linha em produção usa essa origem (0 itens na fila e 0 bases legais, verificado antes da migração).

-- Os CHECKs da 9514 são sem nome: o Postgres os nomeia <tabela>_origin_check.
ALTER TABLE public.prospecting_legal_bases
  DROP CONSTRAINT IF EXISTS prospecting_legal_bases_origin_check;
ALTER TABLE public.prospecting_legal_bases
  ADD CONSTRAINT prospecting_legal_bases_origin_check
    CHECK (origin IN ('site_gerado', 'hunter_b2b'));

ALTER TABLE public.prospecting_queue_items
  DROP CONSTRAINT IF EXISTS prospecting_queue_items_origin_check;
ALTER TABLE public.prospecting_queue_items
  ADD CONSTRAINT prospecting_queue_items_origin_check
    CHECK (origin IN ('site_gerado', 'hunter_b2b'));
