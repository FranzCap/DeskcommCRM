-- manifest: Fila B2B unificada de prospecção (prospecting_legal_bases, prospecting_queue_items, prospecting_send_batches, prospecting_queue_events) com RLS por organization_id, idempotency_key única, reserva atômica e revogação LGPD por opt-out.

-- 1. Bases legais LGPD (legítimo interesse derivado da origem)
CREATE TABLE IF NOT EXISTS public.prospecting_legal_bases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  tenant_id integer NOT NULL,
  lead_id text NOT NULL,
  origin text NOT NULL CHECK (origin IN ('site_gerado', 'hunter_b2b', 'superadmin_pendente')),
  type text NOT NULL DEFAULT 'legitimo_interesse',
  reference text NOT NULL,
  registered_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz NULL,
  revocation_reason text NULL,
  CONSTRAINT prospecting_legal_bases_tenant_lead_origin_key UNIQUE (tenant_id, lead_id, origin)
);

-- 2. Itens da fila unificada de prospecção
CREATE TABLE IF NOT EXISTS public.prospecting_queue_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  tenant_id integer NOT NULL,
  lead_id text NOT NULL,
  origin text NOT NULL CHECK (origin IN ('site_gerado', 'hunter_b2b', 'superadmin_pendente')),
  priority integer NOT NULL,
  status text NOT NULL CHECK (status IN (
    'pending', 'reserved', 'sending', 'sent', 'failed', 'replied', 'optout', 'cancelled', 'blocked_lgpd'
  )),
  campaign_id uuid NULL,
  channel_session_id text NULL,
  agent_id text NULL,
  contact_id text NULL,
  conversation_id text NULL,
  site_url text NULL,
  legal_basis_id uuid NOT NULL REFERENCES public.prospecting_legal_bases(id),
  idempotency_key text NOT NULL UNIQUE,
  external_id text NULL,
  attempts integer NOT NULL DEFAULT 0,
  last_error text NULL,
  reserved_at timestamptz NULL,
  sent_at timestamptz NULL,
  next_send_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT prospecting_queue_items_non_t2_only_site CHECK (
    tenant_id = 2 OR origin = 'site_gerado'
  )
);

CREATE INDEX IF NOT EXISTS idx_prospecting_queue_items_dispatch
  ON public.prospecting_queue_items (status, priority DESC, created_at ASC)
  WHERE status IN ('pending', 'reserved');

CREATE INDEX IF NOT EXISTS idx_prospecting_queue_items_org_channel
  ON public.prospecting_queue_items (organization_id, channel_session_id, status);

-- 3. Lotes de cadência anti-ban por canal
CREATE TABLE IF NOT EXISTS public.prospecting_send_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  channel_session_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'paused', 'completed')),
  batch_number integer NOT NULL DEFAULT 1,
  messages_in_batch integer NOT NULL DEFAULT 0,
  target_batch_size integer NOT NULL DEFAULT 3,
  next_send_at timestamptz NULL,
  pause_until timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_prospecting_send_batches_channel
  ON public.prospecting_send_batches (organization_id, channel_session_id, created_at DESC);

-- 4. Trilha de auditoria da fila
CREATE TABLE IF NOT EXISTS public.prospecting_queue_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  queue_item_id uuid NOT NULL REFERENCES public.prospecting_queue_items(id) ON DELETE CASCADE,
  event_type text NOT NULL CHECK (event_type IN (
    'created', 'legal_basis_registered', 'reserved', 'sent', 'failed',
    'blocked_lgpd', 'optout', 'revoked', 'cancelled'
  )),
  request_id text NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_prospecting_queue_events_item
  ON public.prospecting_queue_events (queue_item_id, created_at DESC);

-- 5. RLS por organization_id + grants/revokes
ALTER TABLE public.prospecting_legal_bases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prospecting_queue_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prospecting_send_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prospecting_queue_events ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'prospecting_legal_bases' AND policyname = 'tenant_isolation_prospecting_legal_bases_all'
  ) THEN
    CREATE POLICY tenant_isolation_prospecting_legal_bases_all ON public.prospecting_legal_bases
      USING (organization_id IN (SELECT fn_user_org_ids()))
      WITH CHECK (organization_id IN (SELECT fn_user_org_ids()));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'prospecting_queue_items' AND policyname = 'tenant_isolation_prospecting_queue_items_all'
  ) THEN
    CREATE POLICY tenant_isolation_prospecting_queue_items_all ON public.prospecting_queue_items
      USING (organization_id IN (SELECT fn_user_org_ids()))
      WITH CHECK (organization_id IN (SELECT fn_user_org_ids()));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'prospecting_send_batches' AND policyname = 'tenant_isolation_prospecting_send_batches_all'
  ) THEN
    CREATE POLICY tenant_isolation_prospecting_send_batches_all ON public.prospecting_send_batches
      USING (organization_id IN (SELECT fn_user_org_ids()))
      WITH CHECK (organization_id IN (SELECT fn_user_org_ids()));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'prospecting_queue_events' AND policyname = 'tenant_isolation_prospecting_queue_events_all'
  ) THEN
    CREATE POLICY tenant_isolation_prospecting_queue_events_all ON public.prospecting_queue_events
      USING (organization_id IN (SELECT fn_user_org_ids()))
      WITH CHECK (organization_id IN (SELECT fn_user_org_ids()));
  END IF;
END $$;

REVOKE ALL ON public.prospecting_legal_bases FROM anon, public;
REVOKE ALL ON public.prospecting_queue_items FROM anon, public;
REVOKE ALL ON public.prospecting_send_batches FROM anon, public;
REVOKE ALL ON public.prospecting_queue_events FROM anon, public;

GRANT SELECT, INSERT, UPDATE ON public.prospecting_legal_bases TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.prospecting_queue_items TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.prospecting_send_batches TO authenticated, service_role;
GRANT SELECT, INSERT ON public.prospecting_queue_events TO authenticated, service_role;
