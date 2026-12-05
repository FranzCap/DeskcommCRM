-- manifest: contato passado na conversa vira abordagem ao decisor (contato_indicado): origem nova nos CHECKs da fila, coluna indicacao no item e tabela contatos_indicados com RLS por organization_id.
-- =============================================================================
-- Migration 9526: contato passado vira abordagem ao decisor (contato_indicado)
-- =============================================================================
--
-- (1) Origem nova 'contato_indicado' nos CHECKs de origin das duas tabelas da
-- fila. Os nomes são os da 9517 (que recriou os CHECKs sem nome da 9514 com
-- nome explícito). A lista atual é ('site_gerado', 'hunter_b2b') — a 9517
-- removeu 'superadmin_pendente' em 02/dez, então ele NÃO volta aqui.
-- (2) O CHECK de tenant fora do 2: só 'site_gerado' valia; o indicado vale
-- para qualquer tenant, então entra 'contato_indicado' na lista.
-- (3) Coluna indicacao jsonb no item — o contexto da indicação, lido pelo
-- tick na hora de gerar a abordagem.
-- (4) Tabela public.contatos_indicados — a trilha de auditoria da indicação
-- (quem passou, quando, em qual conversa), com RLS por organization_id no
-- padrão das tabelas da fila (9514). Unicidade por mensagem de origem: a
-- reentrega do mesmo evento de webhook não cria segunda linha.

ALTER TABLE public.prospecting_legal_bases
  DROP CONSTRAINT IF EXISTS prospecting_legal_bases_origin_check;
ALTER TABLE public.prospecting_legal_bases
  ADD CONSTRAINT prospecting_legal_bases_origin_check
    CHECK (origin IN ('site_gerado', 'hunter_b2b', 'contato_indicado'));

ALTER TABLE public.prospecting_queue_items
  DROP CONSTRAINT IF EXISTS prospecting_queue_items_origin_check;
ALTER TABLE public.prospecting_queue_items
  ADD CONSTRAINT prospecting_queue_items_origin_check
    CHECK (origin IN ('site_gerado', 'hunter_b2b', 'contato_indicado'));

ALTER TABLE public.prospecting_queue_items
  DROP CONSTRAINT IF EXISTS prospecting_queue_items_non_t2_only_site;
ALTER TABLE public.prospecting_queue_items
  ADD CONSTRAINT prospecting_queue_items_non_t2_only_site
    CHECK (tenant_id = 2 OR origin IN ('site_gerado', 'contato_indicado'));

ALTER TABLE public.prospecting_queue_items
  ADD COLUMN IF NOT EXISTS indicacao jsonb NULL;

CREATE TABLE IF NOT EXISTS public.contatos_indicados (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  contato_id uuid NOT NULL REFERENCES public.contacts(id),
  indicado_por_contato_id uuid NOT NULL REFERENCES public.contacts(id),
  conversa_origem_id uuid NOT NULL REFERENCES public.conversations(id),
  mensagem_origem_id uuid NOT NULL REFERENCES public.messages(id),
  telefone_passado text NOT NULL,
  nome_passado text NULL,
  status text NOT NULL DEFAULT 'pendente'
    CHECK (status IN ('pendente', 'em_andamento', 'concluido', 'recusado')),
  motivo_recusa text NULL,
  queue_item_id uuid NULL REFERENCES public.prospecting_queue_items(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  acted_at timestamptz NULL,
  CONSTRAINT contatos_indicados_org_mensagem_key UNIQUE (organization_id, mensagem_origem_id)
);

ALTER TABLE public.contatos_indicados ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'contatos_indicados' AND policyname = 'tenant_isolation_contatos_indicados_all'
  ) THEN
    CREATE POLICY tenant_isolation_contatos_indicados_all ON public.contatos_indicados
      USING (organization_id IN (SELECT fn_user_org_ids()))
      WITH CHECK (organization_id IN (SELECT fn_user_org_ids()));
  END IF;
END $$;

REVOKE ALL ON public.contatos_indicados FROM anon, public;
GRANT SELECT, INSERT, UPDATE ON public.contatos_indicados TO authenticated, service_role;
