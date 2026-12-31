-- manifest: follow-up sem texto determinístico — action text/template e match_reply viram mensagem/classificação do agente nos grafos gravados, jobs legados perdem corpo pronto e fila B2B perde texto_fixo
-- ---------------------------------------------------------------------------
-- 9537: ordem do dono (31/dez/2026): nenhum agente manda texto pronto,
-- determinístico ou injetado. O runtime já converte legado em turno do
-- agente; esta migration fecha o DADO para nenhum grafo/job/fila vivos
-- carregarem corpo enviável sem modelo.
-- - action text/template -> ai_message com objetivo (mídia preservada);
-- - ai_message perde fallback_template_id (modelo de reserva automático);
-- - match_reply sem save_to -> ai_classify (ids de ramo preservados, arestas
--   intactas; padrão antigo vira pista de sentido, não regra de casamento);
-- - match_reply COM save_to fica: apagar perderia a gravação da resposta, e
--   o runtime já o roda como classificação/pergunta do agente;
-- - job_queue pendente: fixed_body/template viram prompt_hint-objetivo;
-- - prospecting_queue_items: texto_fixo vira indicacao.objetivo_passo.
-- Idempotente: rodar de novo não encontra mais os modos antigos.
-- ---------------------------------------------------------------------------

update public.followup_flow_versions
set graph = jsonb_set(graph, '{nodes}', coalesce((
    select jsonb_agg(
      case
        when n->>'type' = 'action' and n->'config'->>'mode' = 'text' then
          jsonb_set(n, '{config}', jsonb_build_object(
            'mode', 'ai_message',
            'prompt_hint', left('Objetivo deste passo, migrado de texto antigo. Escreva com suas palavras, preservando só links, valores, datas e fatos: ' || coalesce(n->'config'->>'body',''), 1000)
          ) || case when coalesce(n->'config'->>'media_url','') <> '' then jsonb_build_object('media_url', n->'config'->>'media_url') else '{}'::jsonb end)
        when n->>'type' = 'action' and n->'config'->>'mode' = 'template' then
          jsonb_set(n, '{config}', jsonb_build_object(
            'mode', 'ai_message',
            'prompt_hint', left('Objetivo deste passo, migrado de modelo antigo. Retome a conversa com suas palavras a partir do histórico e dos fatos reais; referência legada do modelo: ' || coalesce(n->'config'->>'template_id',''), 1000)
          ))
        when n->>'type' = 'action' and n->'config'->>'mode' = 'ai_message' and n->'config' ? 'fallback_template_id' then
          jsonb_set(n, '{config}', (n->'config') - 'fallback_template_id')
        when n->>'type' = 'match_reply' and not (n->'config' ? 'save_to') then
          jsonb_set(jsonb_set(n, '{type}', '"ai_classify"'::jsonb), '{config}', jsonb_build_object(
            'classes', coalesce((select jsonb_agg(b->>'label' order by ord) from jsonb_array_elements(coalesce(n->'config'->'branches','[]'::jsonb)) with ordinality as t(b,ord)), '["resposta"]'::jsonb),
            'branches', coalesce((select jsonb_agg(jsonb_build_object('id', b->>'id', 'label', b->>'label') order by ord) from jsonb_array_elements(coalesce(n->'config'->'branches','[]'::jsonb)) with ordinality as t(b,ord)), '[]'::jsonb),
            'grace_timeout_ms', coalesce((n->'config'->>'grace_timeout_ms')::bigint, 900000),
            'target', 'last_reply',
            'hint', left('Interprete o sentido da resposta, não o texto exato. Pistas antigas: ' || coalesce((select string_agg((b->>'label') || ': ' || coalesce(b->>'pattern',''), '; ' order by ord) from jsonb_array_elements(coalesce(n->'config'->'branches','[]'::jsonb)) with ordinality as t(b,ord)), ''), 500)
          ))
        else n
      end order by ord)
    from jsonb_array_elements(coalesce(graph->'nodes','[]'::jsonb)) with ordinality as t(n,ord)
  ), '[]'::jsonb))
where graph is not null and jsonb_typeof(graph->'nodes') = 'array';

update public.followup_flow_pointers
set draft_graph = jsonb_set(draft_graph, '{nodes}', coalesce((
    select jsonb_agg(
      case
        when n->>'type' = 'action' and n->'config'->>'mode' = 'text' then
          jsonb_set(n, '{config}', jsonb_build_object(
            'mode', 'ai_message',
            'prompt_hint', left('Objetivo deste passo, migrado de texto antigo. Escreva com suas palavras, preservando só links, valores, datas e fatos: ' || coalesce(n->'config'->>'body',''), 1000)
          ) || case when coalesce(n->'config'->>'media_url','') <> '' then jsonb_build_object('media_url', n->'config'->>'media_url') else '{}'::jsonb end)
        when n->>'type' = 'action' and n->'config'->>'mode' = 'template' then
          jsonb_set(n, '{config}', jsonb_build_object(
            'mode', 'ai_message',
            'prompt_hint', left('Objetivo deste passo, migrado de modelo antigo. Retome a conversa com suas palavras a partir do histórico e dos fatos reais; referência legada do modelo: ' || coalesce(n->'config'->>'template_id',''), 1000)
          ))
        when n->>'type' = 'action' and n->'config'->>'mode' = 'ai_message' and n->'config' ? 'fallback_template_id' then
          jsonb_set(n, '{config}', (n->'config') - 'fallback_template_id')
        when n->>'type' = 'match_reply' and not (n->'config' ? 'save_to') then
          jsonb_set(jsonb_set(n, '{type}', '"ai_classify"'::jsonb), '{config}', jsonb_build_object(
            'classes', coalesce((select jsonb_agg(b->>'label' order by ord) from jsonb_array_elements(coalesce(n->'config'->'branches','[]'::jsonb)) with ordinality as t(b,ord)), '["resposta"]'::jsonb),
            'branches', coalesce((select jsonb_agg(jsonb_build_object('id', b->>'id', 'label', b->>'label') order by ord) from jsonb_array_elements(coalesce(n->'config'->'branches','[]'::jsonb)) with ordinality as t(b,ord)), '[]'::jsonb),
            'grace_timeout_ms', coalesce((n->'config'->>'grace_timeout_ms')::bigint, 900000),
            'target', 'last_reply',
            'hint', left('Interprete o sentido da resposta, não o texto exato. Pistas antigas: ' || coalesce((select string_agg((b->>'label') || ': ' || coalesce(b->>'pattern',''), '; ' order by ord) from jsonb_array_elements(coalesce(n->'config'->'branches','[]'::jsonb)) with ordinality as t(b,ord)), ''), 500)
          ))
        else n
      end order by ord)
    from jsonb_array_elements(coalesce(draft_graph->'nodes','[]'::jsonb)) with ordinality as t(n,ord)
  ), '[]'::jsonb))
where draft_graph is not null and jsonb_typeof(draft_graph->'nodes') = 'array';

update public.job_queue
set payload = (payload - 'fixed_body' - 'fixed_variacoes' - 'fixed_media_url' - 'template_id' - 'template_values' - 'fallback_template_id' - 'mode')
  || jsonb_build_object('prompt_hint',
       coalesce(nullif(payload->>'prompt_hint',''),
         left('Objetivo deste retorno, migrado de texto antigo. Escreva com suas palavras a partir dos fatos da conversa: ' || coalesce(payload->>'fixed_body','retomar a conversa'), 1000)))
  || case when coalesce(payload->>'fixed_media_url','') <> '' then jsonb_build_object('media_url', payload->>'fixed_media_url') else '{}'::jsonb end
where status in ('pending','running','retry','processing','queued')
  and (payload ? 'fixed_body' or payload ? 'template_id' or payload ? 'fallback_template_id' or payload->>'mode' = 'template');

update public.prospecting_queue_items
set indicacao = coalesce(indicacao, '{}'::jsonb) || jsonb_build_object('objetivo_passo',
      left('Objetivo desta abordagem, migrado de texto antigo. Escreva com suas palavras a partir dos fatos reais: ' || texto_fixo, 1000)),
    texto_fixo = null
where texto_fixo is not null and btrim(texto_fixo) <> '';
