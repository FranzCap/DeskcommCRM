-- manifest: adiciona configuracao confiavel da Fila B2B em webhook_sources (tenant, campanha, canal, agente)
-- =============================================================================
-- Migration 9516: Configuração da Fila B2B em webhook_sources
-- =============================================================================

ALTER TABLE public.webhook_sources
  ADD COLUMN IF NOT EXISTS fila_b2b_tenant_id integer,
  ADD COLUMN IF NOT EXISTS fila_b2b_campaign_id uuid REFERENCES public.prospecting_campaigns(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS fila_b2b_channel_session_id uuid REFERENCES public.channel_sessions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS fila_b2b_agent_id uuid REFERENCES public.ai_agents(id) ON DELETE SET NULL;

-- Seed idempotente para a fonte oficial fralib_builder_site_handoff (Tenant 2)
UPDATE public.webhook_sources ws
   SET fila_b2b_tenant_id = 2,
       fila_b2b_campaign_id = '46facf0b-a233-48c9-abb2-22aa3a685d46',
       fila_b2b_channel_session_id = '60a87f28-0489-4af1-8ffb-cb962cb84bde',
       fila_b2b_agent_id = '22222222-2222-4222-2222-222222222222'
 WHERE ws.path_token = 'fralib_builder_site_handoff'
   AND ws.organization_id = '92049684-0000-4000-8000-000000000001'
   AND EXISTS (SELECT 1 FROM public.prospecting_campaigns c WHERE c.id = '46facf0b-a233-48c9-abb2-22aa3a685d46')
   AND EXISTS (SELECT 1 FROM public.channel_sessions cs WHERE cs.id = '60a87f28-0489-4af1-8ffb-cb962cb84bde')
   AND EXISTS (SELECT 1 FROM public.ai_agents a WHERE a.id = '22222222-2222-4222-2222-222222222222');
