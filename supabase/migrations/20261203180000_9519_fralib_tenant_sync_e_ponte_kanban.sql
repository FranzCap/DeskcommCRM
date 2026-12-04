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
  -- A policy ALL da primeira versão da 9519 (nunca juntada) é substituída
  -- pelas quatro por comando: o teste 0150 reprova policy ALL só-tenancy
  -- em tabela nova (sem role_at_least). A checagem de tenancy é a mesma
  -- nas quatro; nada muda no acesso (tabela continua só-do-servidor:
  -- REVOKE de anon/authenticated + GRANT só para service_role, abaixo).
  DROP POLICY IF EXISTS tenant_isolation_fralib_tenant_settings_all ON public.fralib_tenant_settings;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'fralib_tenant_settings' AND policyname = 'tenant_isolation_fralib_tenant_settings_select'
  ) THEN
    CREATE POLICY tenant_isolation_fralib_tenant_settings_select ON public.fralib_tenant_settings
      FOR SELECT
      USING (organization_id IN (SELECT fn_user_org_ids()));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'fralib_tenant_settings' AND policyname = 'tenant_isolation_fralib_tenant_settings_insert'
  ) THEN
    CREATE POLICY tenant_isolation_fralib_tenant_settings_insert ON public.fralib_tenant_settings
      FOR INSERT
      WITH CHECK (organization_id IN (SELECT fn_user_org_ids()));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'fralib_tenant_settings' AND policyname = 'tenant_isolation_fralib_tenant_settings_update'
  ) THEN
    CREATE POLICY tenant_isolation_fralib_tenant_settings_update ON public.fralib_tenant_settings
      FOR UPDATE
      USING (organization_id IN (SELECT fn_user_org_ids()))
      WITH CHECK (organization_id IN (SELECT fn_user_org_ids()));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'fralib_tenant_settings' AND policyname = 'tenant_isolation_fralib_tenant_settings_delete'
  ) THEN
    CREATE POLICY tenant_isolation_fralib_tenant_settings_delete ON public.fralib_tenant_settings
      FOR DELETE
      USING (organization_id IN (SELECT fn_user_org_ids()));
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
