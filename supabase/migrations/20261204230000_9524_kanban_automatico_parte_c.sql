-- manifest: kanban automático, parte C (plano 03/dez): (1) a fonte webhook do FraLib Engine passa a criar o lead em Lead Capturado (hint `new`) em vez de Abordado D0; (2) a etapa `chamar-humano` nasce nos funis SDR existentes, para o handoff mover o card
-- =============================================================================
-- Migration 9524: Kanban automático, parte C — nascimento em Lead Capturado + etapa chamar-humano
-- =============================================================================
--
-- (1) NASCIMENTO EM LEAD CAPTURADO. O webhook genérico de captação
-- (`app/api/v1/webhooks/in/[token]/route.ts`) cria o lead em
-- `webhook_sources.default_stage_id` — essa coluna É o nascimento, por
-- desenho. A fonte "FraLib Engine - Site Generation Handoff" do tenant 2
-- (`56490003-beef-...-0003`) ainda aponta para Abordado D0 (`f6f6e626`,
-- hint `contacted`): o card já nascia "abordado", antes de qualquer envio, e
-- o quadro não mostrava a fila. As fontes por tenant (77–90) já apontam
-- para o estágio `new` dos próprios funis — o provisionamento
-- (`provision_tenant.py`, e o porte dele na PR #10 do fralib-core) já grava
-- `Lead Capturado` certo — e saem daqui sem tocar em nada.
--
-- Resolve pelo hint `new` do PRÓPRIO funil da fonte, nunca por id fixo: cada
-- tenant tem o seu funil e os ids mudam por instalação. O caminho de reuso
-- do webhook (`etapaAlvoDoEnvio`, só para frente) lê o mesmo
-- `default_stage_id`: com o dado corrigido, um `site_ready` duplicado não
-- empurra mais um card de Lead Capturado para Abordado D0 sem envio.
-- Idempotente: reaplicar não muda nenhuma linha (`IS DISTINCT FROM`).
-- Medido ao vivo antes de escrever (04/dez/2026): exatamente 1 fonte muda
-- (a do tenant 2); as outras 9 já estão em `new`.
--
-- (2) ETAPA `chamar-humano` NOS FUNIS SDR. O handoff já sabe mover o card
-- para a etapa de slug `chamar-humano` quando o tenant a criou
-- (`lib/leads/handoff-stage-move.ts`, opt-in por slug) — mas nenhum funil a
-- tem, então o handoff nunca move o card. A etapa nasce nos funis
-- "Prospeccao SDR & Demonstracao" que já têm ao menos um estágio com
-- `agent_stage_hint` (funil onde o agente opera) e ainda não têm a etapa
-- (nem `chamar-humano` nem o slug legado `chamar_humano`).
--
-- `agent_stage_hint` NULL: handoff não é passo do grafo `lead_state`
-- (`new → contacted → qualifying → qualified → negotiating → won | lost`),
-- é destino do orquestrador por slug. Não é ganho nem perda.
-- `requires_human` FALSE de propósito: a flag tem sentido INVERSO
-- (`checkG4Stage`: lead JÁ numa etapa assim dispara handoff) e marcá-la na
-- etapa de destino arriscaria retrigger. Posição = max+10 (70 no funil do
-- tenant 2). Adicionar a etapa NÃO move nenhum lead — só habilita o
-- movimento que o handoff já sabe fazer. Idempotente: reaplicar não insere
-- nada (guardas `NOT EXISTS`).
-- Medido ao vivo antes de escrever (04/dez/2026): 10 funis no escopo, 0 com
-- a etapa. Os outros 10 funis com hint (Maxtec, SaaS, tokens, Pedidos)
-- ficam fora: não são funis SDR desta frente.
--
-- O que esta migration NÃO faz (decisões pendentes do dono, §6D do plano):
-- estágio "Qualificado" (hint `qualified`), renomear "Lead Capturado" para
-- "Na fila de envio", nem primeira resposta movendo sozinha para Diagnóstico.

-- (1) Nascimento em Lead Capturado.
UPDATE public.webhook_sources ws
   SET default_stage_id = novo.id
  FROM public.crm_stages novo
 WHERE ws.name LIKE 'FraLib Engine - Site Generation Handoff%'
   AND ws.default_pipeline_id IS NOT NULL
   AND novo.pipeline_id = ws.default_pipeline_id
   AND novo.agent_stage_hint = 'new'
   AND novo.is_archived = false
   AND ws.default_stage_id IS DISTINCT FROM novo.id;

-- (2) Etapa `chamar-humano` nos funis SDR existentes.
INSERT INTO public.crm_stages
  (organization_id, pipeline_id, name, slug, description, position, color,
   is_won, is_lost, is_archived, agent_stage_hint, requires_human)
SELECT p.organization_id, p.id, 'Chamar humano', 'chamar-humano',
       NULL,
       COALESCE((SELECT max(position) FROM public.crm_stages s WHERE s.pipeline_id = p.id), 0) + 10,
       '#F97316', false, false, false, NULL, false
  FROM public.crm_pipelines p
 WHERE p.name = 'Prospeccao SDR & Demonstracao'
   AND EXISTS (SELECT 1 FROM public.crm_stages s
                WHERE s.pipeline_id = p.id AND s.is_archived = false
                  AND s.agent_stage_hint IS NOT NULL)
   AND NOT EXISTS (SELECT 1 FROM public.crm_stages s
                    WHERE s.pipeline_id = p.id
                      AND s.slug IN ('chamar-humano', 'chamar_humano'));
