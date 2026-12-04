-- manifest: Ligação admin FraLib → agente → fila B2B → kanban: (1) cópia por tenant da config do admin (`fralib_tenant_settings`, escrita só pelo endpoint de sync autenticado); (2) rastro da ponte para o kanban em `prospecting_queue_events` (dois tipos novos de evento, sem tocar nos existentes).

CREATE TABLE IF NOT EXISTS public.fralib_tenant_settings (
  tenant_id integer PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  payload jsonb NOT NULL,
  origem text NOT NULL DEFAULT 'sync_fralib',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_fralib_tenant_settings_org
  ON public.fralib_tenant_settings (organization_id);

ALTER TABLE public.fralib_tenant_settings ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'fralib_tenant_settings' AND policyname = 'tenant_isolation_fralib_tenant_settings_all'
  ) THEN
    CREATE POLICY tenant_isolation_fralib_tenant_settings_all ON public.fralib_tenant_settings
      USING (organization_id IN (SELECT fn_user_org_ids()))
      WITH CHECK (organization_id IN (SELECT fn_user_org_ids()));
  END IF;
END $$;

REVOKE ALL ON public.fralib_tenant_settings FROM anon, authenticated, public;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.fralib_tenant_settings TO service_role;

-- Rastro da ponte Deskcomm → kanban da FraLib: o tick registra aqui o envio
-- (ou a falha) da notificação de stage, por item da fila. O CHECK é
-- recriado com os dois tipos novos; os oito existentes não mudam.
ALTER TABLE public.prospecting_queue_events
  DROP CONSTRAINT IF EXISTS prospecting_queue_events_event_type_check;
ALTER TABLE public.prospecting_queue_events
  ADD CONSTRAINT prospecting_queue_events_event_type_check
    CHECK (event_type IN (
      'created', 'legal_basis_registered', 'reserved', 'sent', 'failed',
      'blocked_lgpd', 'optout', 'revoked', 'cancelled',
      'ponte_kanban_enviada', 'ponte_kanban_falhou'
    ));
