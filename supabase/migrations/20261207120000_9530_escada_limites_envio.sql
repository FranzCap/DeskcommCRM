-- manifest: Escada de limites de envio da Fila B2B (peça 8): estado por tenant (prospecting_escada), trilha de subidas/descidas (prospecting_escada_eventos), backfill §6 (tenant 2 passo 2/30, 77 e 82 passo 0/10, demais passo 0/5) e daily_limit da campanha alinhado ao teto de entrada.
--
-- A escada é POR NÚMERO / POR TENANT (DESENHO.md, peça 7; decisões §8 do dono, 06/dez/2026):
--   passos 5 → 13 → 25 → 50 → 50 (teto operacional); subida automática com
--   registro; descida imediata (falha de entrega > 20%/dia, 2+ STOPs/dia, sessão
--   restrita); novos tenants começam no passo 0 (5/dia).
-- O tick continua lendo UM número só (`daily_limit` da campanha): a escada é o
-- controlador que escreve esse limite. Sem linha em `prospecting_escada`, a org
-- não muda nada (o comportamento de hoje vale para quem não é tenant FraLib).
--
-- NÚMERO DA MIGRATION: 9530 é o próximo livre após a 9529 (peça 4, rodada 2).
-- Se a main andou e outro número ocupou 9530, RENUMERAR antes de abrir a PR.

CREATE TABLE IF NOT EXISTS public.prospecting_escada (
  organization_id uuid NOT NULL,
  tenant_id integer NOT NULL,
  passo smallint NOT NULL DEFAULT 0 CHECK (passo BETWEEN 0 AND 4),
  teto_aplicado integer NOT NULL DEFAULT 5 CHECK (teto_aplicado >= 1),
  -- Direito adquirido (§6): o teto que o tenant já tinha e que a escada não
  -- pode tirar (2 → 30, 77/82 → 10). Quando o degrau alcança, deixa de valer.
  teto_direito_adquirido integer NULL CHECK (teto_direito_adquirido IS NULL OR teto_direito_adquirido >= 1),
  dias_saudaveis integer NOT NULL DEFAULT 0 CHECK (dias_saudaveis >= 0),
  dias_medidos integer NOT NULL DEFAULT 0 CHECK (dias_medidos >= 0),
  dias_no_teto integer NOT NULL DEFAULT 0 CHECK (dias_no_teto >= 0),
  respostas_no_passo integer NOT NULL DEFAULT 0 CHECK (respostas_no_passo >= 0),
  enviados_no_passo integer NOT NULL DEFAULT 0 CHECK (enviados_no_passo >= 0),
  taxa_resposta_passo_anterior numeric NULL CHECK (taxa_resposta_passo_anterior IS NULL OR (taxa_resposta_passo_anterior >= 0 AND taxa_resposta_passo_anterior <= 1)),
  entrou_no_passo_em date NOT NULL DEFAULT CURRENT_DATE,
  trava_subida_ate date NULL,
  fixado_manualmente boolean NOT NULL DEFAULT false,
  ultima_avaliacao_em date NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, tenant_id)
);

CREATE TABLE IF NOT EXISTS public.prospecting_escada_eventos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  tenant_id integer NOT NULL,
  tipo text NOT NULL CHECK (tipo IN ('subida', 'descida', 'clamp', 'fixacao_manual')),
  de_passo smallint NULL,
  para_passo smallint NULL,
  de_teto integer NULL,
  para_teto integer NULL,
  motivo text NOT NULL,
  checagens jsonb NOT NULL DEFAULT '{}'::jsonb,
  request_id text NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Leitura do dia no tick: enviados do tenant no dia.
CREATE INDEX IF NOT EXISTS idx_prospecting_queue_items_escada
  ON public.prospecting_queue_items (organization_id, tenant_id, status, sent_at);
-- Leitura do dia no tick: falhas de entrega marcadas (`falha_de_entrega`).
CREATE INDEX IF NOT EXISTS idx_prospecting_queue_events_escada
  ON public.prospecting_queue_events (organization_id, created_at);
-- STOPs da semana e respostas do dia, por org.
CREATE INDEX IF NOT EXISTS idx_contacts_escada_stops
  ON public.contacts (organization_id, blocked_at)
  WHERE blocked_reason = 'stop_keyword';
CREATE INDEX IF NOT EXISTS idx_conversations_escada_respostas
  ON public.conversations (organization_id, last_inbound_at);

ALTER TABLE public.prospecting_escada ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prospecting_escada_eventos ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'prospecting_escada' AND policyname = 'tenant_isolation_prospecting_escada_all'
  ) THEN
    CREATE POLICY tenant_isolation_prospecting_escada_all ON public.prospecting_escada
      USING (organization_id IN (SELECT fn_user_org_ids()))
      WITH CHECK (organization_id IN (SELECT fn_user_org_ids()));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'prospecting_escada_eventos' AND policyname = 'tenant_isolation_prospecting_escada_eventos_all'
  ) THEN
    CREATE POLICY tenant_isolation_prospecting_escada_eventos_all ON public.prospecting_escada_eventos
      USING (organization_id IN (SELECT fn_user_org_ids()))
      WITH CHECK (organization_id IN (SELECT fn_user_org_ids()));
  END IF;
END $$;

REVOKE ALL ON public.prospecting_escada FROM anon, public;
REVOKE ALL ON public.prospecting_escada_eventos FROM anon, public;

GRANT SELECT, INSERT, UPDATE ON public.prospecting_escada TO authenticated, service_role;
GRANT SELECT, INSERT ON public.prospecting_escada_eventos TO authenticated, service_role;

-- BACKFILL (§6 do desenho): cada tenant com fonte de fila entra na escada no
-- passo do seu teto atual, com o direito adquirido — ninguém desce por causa
-- da escada no dia da adoção. O `daily_limit` da campanha é alinhado ao teto
-- de entrada (o provisionamento copiava o config do tenant 2, então o valor
-- gravado não era confiável: aqui ele fica determinístico).
INSERT INTO public.prospecting_escada
  (organization_id, tenant_id, passo, teto_aplicado, teto_direito_adquirido)
SELECT DISTINCT ON (w.organization_id, w.fila_b2b_tenant_id)
       w.organization_id, w.fila_b2b_tenant_id,
       CASE WHEN w.fila_b2b_tenant_id = 2 THEN 2 ELSE 0 END,
       CASE WHEN w.fila_b2b_tenant_id = 2 THEN 30
            WHEN w.fila_b2b_tenant_id IN (77, 82) THEN 10
            ELSE 5 END,
       CASE WHEN w.fila_b2b_tenant_id = 2 THEN 30
            WHEN w.fila_b2b_tenant_id IN (77, 82) THEN 10
            ELSE NULL END
  FROM public.webhook_sources w
 WHERE w.fila_b2b_tenant_id IS NOT NULL
 ORDER BY w.organization_id, w.fila_b2b_tenant_id, w.created_at ASC
ON CONFLICT (organization_id, tenant_id) DO NOTHING;

UPDATE public.prospecting_campaigns c
   SET config = coalesce(c.config, '{}'::jsonb) || jsonb_build_object('daily_limit',
         CASE WHEN w.fila_b2b_tenant_id = 2 THEN 30
              WHEN w.fila_b2b_tenant_id IN (77, 82) THEN 10
              ELSE 5 END),
       updated_at = now()
  FROM public.webhook_sources w
 WHERE w.fila_b2b_campaign_id = c.id
   AND w.fila_b2b_tenant_id IS NOT NULL
   AND (c.config->>'daily_limit') IS DISTINCT FROM
       (CASE WHEN w.fila_b2b_tenant_id = 2 THEN '30'
             WHEN w.fila_b2b_tenant_id IN (77, 82) THEN '10'
             ELSE '5' END);
