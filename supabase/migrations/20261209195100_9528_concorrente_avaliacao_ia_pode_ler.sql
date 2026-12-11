-- manifest: declara os campos concorrente e avaliacao (legíveis pela IA) nos funis de prospecção SDR de todos os tenants, para que o turno de resposta receba os dados reais do card do negócio (via carregarBlocoDoNegocio) em vez de o modelo omitir ou inventar; idempotente, só acrescenta a chave que ainda não existe.
-- =============================================================================
-- Migration 9528: concorrente e avaliacao legíveis pela IA nos funis SDR
-- =============================================================================
--
-- Só o funil "Prospeccao SDR & Demonstracao" da org SDR do tenant 2 declarava
-- os dois campos. Sem a declaração, `carregarBlocoDoNegocio` não os entrega
-- ao modelo (a marca `ia_pode_ler: true` é consentimento, e campo sem ela
-- fica no card — issue #4669), e o turno de resposta nunca recebia o
-- concorrente nem a avaliação do lead.
--
-- Idempotente: cada chave só é acrescentada quando o array `fields` ainda não
-- a contém (`@>`); funil que já tem as duas não é tocado, e rodar de novo não
-- duplica. A definição é a mesma do funil que já declara:
-- `{"key":"concorrente","type":"text","label":"Concorrente","ia_pode_ler":true}`
-- e `{"key":"avaliacao","type":"text","label":"Avaliação","ia_pode_ler":true}`.
update public.crm_pipelines p
   set settings = jsonb_set(
         coalesce(p.settings, '{}'::jsonb),
         '{fields}',
         coalesce(p.settings->'fields', '[]'::jsonb)
         || (case when coalesce(p.settings->'fields', '[]'::jsonb) @> '[{"key":"concorrente"}]'::jsonb then '[]'::jsonb else '[{"key":"concorrente","type":"text","label":"Concorrente","ia_pode_ler":true}]'::jsonb end)
         || (case when coalesce(p.settings->'fields', '[]'::jsonb) @> '[{"key":"avaliacao"}]'::jsonb then '[]'::jsonb else '[{"key":"avaliacao","type":"text","label":"Avaliação","ia_pode_ler":true}]'::jsonb end)
       )
 where p.name = 'Prospeccao SDR & Demonstracao';
