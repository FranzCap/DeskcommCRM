-- manifest: SDR fonte unica da regra (memoria duplicada arquivada, KB de regra desligada nos tenants)
-- ---------------------------------------------------------------------------
-- 9531: Simplificacao SDR igual ao 8513 (dono, 2026-12-15). A regra de venda
-- vivia em 7 lugares; fonte unica passa a ser prompt do roteiro + brief da
-- etapa + validador de mentira provada. Esta migration tira a duplicacao dos
-- tenants existentes (slug fralib-tenant-%; fralib-sdr/tenant 2 e fralib-saas
-- intocados):
--  1. entradas de memoria "Roteiro novo: ..." arquivadas (regra repetida);
--  2. fontes de conhecimento de REGRA desligadas; ficam so as de FATO
--     (preco/escala, site pronto, horario, LGPD, email).
-- Idempotente: so toca o que ainda esta ativo.
UPDATE public.org_memory_entries e
   SET status = 'archived'
  FROM public.organizations o
 WHERE o.id = e.organization_id
   AND o.slug LIKE 'fralib-tenant-%'
   AND e.status = 'active'
   AND e.title LIKE 'Roteiro novo:%';

UPDATE public.ai_knowledge_sources s
   SET is_active = false, updated_at = now()
  FROM public.organizations o
 WHERE o.id = s.organization_id
   AND o.slug LIKE 'fralib-tenant-%'
   AND s.is_active = true
   AND s.name IN (
     'O que é a FraLib',
     'O que a FraLib faz por agências',
     'Como funciona a parceria para agências',
     'Regra de escopo: B2B e SDR nunca se misturam',
     'Quando o lead diz não, pede para parar ou pede humano',
     'Como funciona o atendimento humano',
     'Roteiro da venda: as etapas na ordem',
     'Abordagem: a primeira mensagem',
     'Diagnóstico sem travar',
     'Apresentação do site: quando mandar o link',
     'Preço e valor: link antes do preço',
     'Objeções: como contornar',
     'Insistência certa: quantas vezes e quando parar',
     'Quando passar para humano',
     'Não repetir: ler o histórico antes de responder',
     'Fechamento: pedir a decisão'
   );
