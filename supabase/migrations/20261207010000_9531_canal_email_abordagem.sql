-- manifest: canal de e-mail na abordagem (fila B2B): tabela prospecting_email_envios (aceite + bounce por envio), eventos email_enviado/email_falhou na trilha da fila.
-- =============================================================================
-- Migration 9531: canal de e-mail na abordagem (fila B2B)
-- =============================================================================
--
-- (1) Tabela public.prospecting_email_envios — UMA linha por e-mail enviado
-- (ou tentado) na abordagem: da fila ou da ferramenta do agente. É a prova
-- de envio que o dono pediu (05/dez): o ACEITE do servidor
-- (`provider_message_id` + status `aceito`) e o BOUNCE, que só chega depois,
-- pelo webhook (`devolvido` + `bounced_at` + motivo). "Lido" não é prova e
-- não tem coluna: abertura/clique do webhook são ignorados na rota.
--
-- Sem endereço de e-mail nesta tabela, de propósito: o endereço mora só em
-- `contacts.email`. Aqui só há ids (organização, item da fila, contato,
-- conversa) + o id do provedor + o estado. Anonimizar o contato não precisa
-- redigir nada aqui — não há dado pessoal — então não há gatilho LGPD.
--
-- (2) O vocabulário de `prospecting_queue_events` ganha `email_enviado` e
-- `email_falhou` (o CHECK é recriado com os tipos antigos + os dois novos,
-- padrão da 9519). `sem_email` NÃO vira evento: o item sem e-mail é o caso
-- comum, e a ausência da linha de entrega é o registro.
--
-- (3) RLS por organization_id no padrão das tabelas da fila (9514/9515):
-- leitura por organização; escrita a partir de `agent` (o molde da 9515 —
-- a policy `ALL` só-tenancy deixaria o `viewer` reescrever a trilha falando
-- direto com o PostgREST).
--
-- (4) As três travas do suporte, DEPOIS da tabela e dos grants.

CREATE TABLE IF NOT EXISTS public.prospecting_email_envios (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  queue_item_id uuid NULL REFERENCES public.prospecting_queue_items(id) ON DELETE SET NULL,
  contact_id uuid NULL REFERENCES public.contacts(id) ON DELETE SET NULL,
  conversation_id uuid NULL REFERENCES public.conversations(id) ON DELETE SET NULL,
  provider_message_id text NULL,
  status text NOT NULL DEFAULT 'aceito'
    CHECK (status IN ('aceito', 'entregue', 'devolvido', 'reclamado', 'adiado', 'falhou')),
  via text NULL CHECK (via IN ('resend', 'smtp')),
  motivo_falha text NULL,
  detalhe_falha text NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz NULL,
  bounced_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT prospecting_email_envios_org_provider_key UNIQUE (organization_id, provider_message_id)
);

CREATE INDEX IF NOT EXISTS idx_prospecting_email_envios_item
  ON public.prospecting_email_envios (queue_item_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_prospecting_email_envios_contato
  ON public.prospecting_email_envios (organization_id, contact_id, created_at DESC);

ALTER TABLE public.prospecting_email_envios ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_prospecting_email_envios_all ON public.prospecting_email_envios;
DROP POLICY IF EXISTS tenant_isolation_prospecting_email_envios_select ON public.prospecting_email_envios;
DROP POLICY IF EXISTS tenant_isolation_prospecting_email_envios_write ON public.prospecting_email_envios;
CREATE POLICY tenant_isolation_prospecting_email_envios_select ON public.prospecting_email_envios
  FOR SELECT USING (organization_id IN (SELECT fn_user_org_ids()));
CREATE POLICY tenant_isolation_prospecting_email_envios_write ON public.prospecting_email_envios
  FOR ALL USING (organization_id IN (SELECT fn_user_org_ids()) AND fn_role_at_least(organization_id, 'agent'))
  WITH CHECK (organization_id IN (SELECT fn_user_org_ids()) AND fn_role_at_least(organization_id, 'agent'));

REVOKE ALL ON public.prospecting_email_envios FROM anon, public;
GRANT SELECT, INSERT, UPDATE ON public.prospecting_email_envios TO authenticated, service_role;

-- (2) Trilha da fila: os dois eventos novos do e-mail.
ALTER TABLE public.prospecting_queue_events
  DROP CONSTRAINT IF EXISTS prospecting_queue_events_event_type_check;
ALTER TABLE public.prospecting_queue_events
  ADD CONSTRAINT prospecting_queue_events_event_type_check
    CHECK (event_type IN (
      'created', 'legal_basis_registered', 'reserved', 'sent', 'failed',
      'blocked_lgpd', 'optout', 'revoked', 'cancelled', 'replied',
      'ponte_kanban_enviada', 'ponte_kanban_falhou',
      'email_enviado', 'email_falhou'
    ));

-- (4) As três travas do suporte, DEPOIS da tabela e dos grants. A varredura
-- de `fn_aplicar_travas_de_suporte()` percorre `pg_class` no momento em que
-- roda; sem esta linha a tabela fica sem `support_write_insert/update/delete`
-- na instalação por migrations (e o baseline as planta no seu apêndice).
DO $f$
BEGIN
  PERFORM public.fn_aplicar_travas_de_suporte();
END $f$;
