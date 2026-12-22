-- manifest: A/B SDR decisao sem risco + fato real primeiro (alocacao estavel, clone B por org, metricas e relatorio; tenant 2 fora)
-- ---------------------------------------------------------------------------
-- 9532 (dono, 2026-12-22): teste A/B do SDR de venda de sites.
--  A = script por etapas de hoje. B = decisao sem risco (saturacao, site
--  pronto, ver sem custo, publicar tem custo). Regra comum A/B: fato real
--  do card primeiro (nome, servico/categoria, cidade, nota/reviews) antes
--  de site/concorrente; concorrente so com prova conferida; link so com
--  autorizacao. Tenant 2 fora do experimento e da atualizacao de prompt.
--  B nasce como clone do agente da propria org (mesma persona/modelo/tools),
--  sem canal (fora do roteador do numero), na mesma campanha e mesmo teto.
--  Alocacao estavel por contato no enqueue (codigo); aqui ficam o
--  provisionamento, o registro de alocacao/eventos e o relatorio.
-- Idempotente: pode rodar de novo sem duplicar clone, prompt ou metrica.
-- ---------------------------------------------------------------------------

-- 1. Tabelas de alocacao e eventos -------------------------------------------
create table if not exists public.sdr_experiment_assignments (
  id uuid primary key default gen_random_uuid(),
  experiment text not null,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  tenant_id integer,
  campaign_id uuid,
  contact_id uuid,
  lead_id text,
  conversation_id uuid,
  variant text not null check (variant in ('A','B')),
  agent_id uuid,
  excluded_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists sdr_experiment_assignments_unico
  on public.sdr_experiment_assignments (experiment, organization_id, coalesce(contact_id::text, lead_id));
create index if not exists sdr_experiment_assignments_org_idx
  on public.sdr_experiment_assignments (organization_id, experiment, variant);

create table if not exists public.sdr_experiment_events (
  id uuid primary key default gen_random_uuid(),
  experiment text not null,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  tenant_id integer,
  assignment_id uuid references public.sdr_experiment_assignments(id) on delete cascade,
  contact_id uuid,
  lead_id text,
  conversation_id uuid,
  variant text check (variant in ('A','B')),
  event_type text not null,
  dedupe_key text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create unique index if not exists sdr_experiment_events_dedupe
  on public.sdr_experiment_events (experiment, organization_id, coalesce(contact_id::text, lead_id), event_type)
  where dedupe_key is null;
create index if not exists sdr_experiment_events_org_idx
  on public.sdr_experiment_events (organization_id, experiment, event_type);

alter table public.sdr_experiment_assignments enable row level security;
alter table public.sdr_experiment_events enable row level security;
revoke all on public.sdr_experiment_assignments from public, anon, authenticated;
revoke all on public.sdr_experiment_events from public, anon, authenticated;

-- 2. Blocos de prompt ----------------------------------------------------------
create or replace function public.sdr_ab_prompt_fato(p_prompt text)
returns text language sql immutable as $$
  select case
    when p_prompt is null then p_prompt
    when p_prompt like '%FATO REAL PRIMEIRO 20261222%' then p_prompt
    else 'FATO REAL PRIMEIRO 20261222 — vale acima de texto antigo que brigue, nos dois scripts.' || chr(10) || chr(10)
      || 'Nas primeiras mensagens cite os dados reais do card ANTES de falar de site ou concorrente: nome da empresa, serviço/categoria, cidade, nota e número de avaliações no Google, e fato do card quando houver. Exemplo de abertura: "Olá, tudo bem? Vi a {empresa}, {serviço} em {cidade}, nota {nota} com {avaliações} avaliações no Google. Falo com o responsável?" Fato que o card não tem se omite — nunca invente nome, cidade, nota, reviews, serviço ou número. Genérico ("empresas como a sua", "bem avaliado" sem número, dor pronta) é proibido.' || chr(10)
      || 'Concorrente só com prova conferida no card, citado pelo nome conferido. Sem prova, não fale de concorrente nem genérico ("concorrente aqui de perto tem site").' || chr(10)
      || 'Link só depois de autorização explícita ou pedido dele para ver. Recusa, robô/menu ou atendente que não é o responsável: nunca link nem pitch completo. Objeção suave não recebe link empurrado: valide, cite o fato real, peça permissão uma vez e deixe a saída ("se preferir, encerro por aqui").' || chr(10) || chr(10)
      || p_prompt
  end;
$$;

create or replace function public.sdr_ab_prompt_b(p_prompt text)
returns text language sql immutable as $$
  select case
    when p_prompt is null then p_prompt
    when p_prompt like '%EXPERIMENTO B — DECISAO SEM RISCO%' then p_prompt
    else 'EXPERIMENTO B — DECISAO SEM RISCO (teste A/B 20261222)' || chr(10) || chr(10)
      || 'Depois do fato real e de ele confirmar que não tem site (ou responder sem recusar), não venda esforço nem promessa: venda decisão sem risco. Diga, em bolhas curtas: sei que oferta de site virou mensagem repetida; por isso não vim te vender uma promessa — montei uma versão com os dados de vocês para você julgar pronta. Ver não custa; só tem custo se decidir publicar. Posso te mostrar? Pare e espere. Sem link junto, sem preço nesta etapa. Se ele autorizar, mande o link real e peça feedback sincero (o que achou, o que mudaria). Preço só depois de ver e interessar, ou se ele insistir perguntando.' || chr(10) || chr(10)
      || public.sdr_ab_prompt_fato(p_prompt)
  end;
$$;

revoke execute on function public.sdr_ab_prompt_fato(text) from public, anon, authenticated;
revoke execute on function public.sdr_ab_prompt_b(text) from public, anon, authenticated;

-- 3. Prompt A: fato real primeiro em todos os SDR (tenant 2 fora) ------------
-- Versao publicada e imutavel (trigger): publica versao NOVA clonada com o
-- bloco de fato, supersede a antiga e aponta o agente para a nova. Tambem
-- corrige versao apontada como publicada mas marcada superseded.
create or replace function public.sdr_ab_publicar_prompt_fato(p_agent_id uuid)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_agent public.ai_agents%rowtype;
  v_old public.ai_agent_versions%rowtype;
  v_new_id uuid;
  v_prompt text;
begin
  select * into v_agent from public.ai_agents where id = p_agent_id for update;
  if not found or v_agent.published_version_id is null then return null; end if;
  select * into v_old from public.ai_agent_versions where id = v_agent.published_version_id;
  if not found then return null; end if;
  v_prompt := public.sdr_ab_prompt_fato(v_old.system_prompt);
  if v_old.system_prompt = v_prompt and v_old.status = 'published' then
    return v_old.id;
  end if;
  insert into public.ai_agent_versions (
    organization_id, agent_id, version_number, system_prompt, provider, model,
    credential_id, tool_ids, trigger_config, channel_session_id, max_steps,
    token_budget, cost_budget_cents, history_message_window, history_token_window,
    handoff_keywords, handoff_tool_enabled, status, published_at, created_by,
    followup, multimodal_input, video_frames_enabled, split_messages,
    split_max_chars, cases_enabled, operator_enabled, operator_model,
    operator_tool_ids, pipeline_ids, knowledge_source_ids, provisioning_origin,
    proposal_ai_draft_enabled, handoff_legal_enabled, voz_enabled, voz_quando,
    reply_min_interval_ms, skill_names, image_vision_enabled, reserve_provider,
    reserve_model, inbound_debounce_ms
  ) select
    organization_id, agent_id,
    (select coalesce(max(version_number), 0) + 1 from public.ai_agent_versions where agent_id = v_old.agent_id),
    v_prompt, provider, model, credential_id, tool_ids, trigger_config,
    channel_session_id, max_steps, token_budget, cost_budget_cents,
    history_message_window, history_token_window, handoff_keywords,
    handoff_tool_enabled, 'published', now(), created_by, followup,
    multimodal_input, video_frames_enabled, split_messages, split_max_chars,
    cases_enabled, operator_enabled, operator_model, operator_tool_ids,
    pipeline_ids, knowledge_source_ids, provisioning_origin,
    proposal_ai_draft_enabled, handoff_legal_enabled, voz_enabled, voz_quando,
    reply_min_interval_ms, skill_names, image_vision_enabled, reserve_provider,
    reserve_model, inbound_debounce_ms
  from public.ai_agent_versions where id = v_old.id
  returning id into v_new_id;
  update public.ai_agent_versions
     set status = 'superseded', superseded_at = now()
   where id = v_old.id and status in ('published','superseded');
  update public.ai_agents
     set published_version_id = v_new_id, system_prompt = v_prompt, updated_at = now()
   where id = p_agent_id;
  return v_new_id;
end;
$$;
revoke execute on function public.sdr_ab_publicar_prompt_fato(uuid) from public, anon, authenticated;

do $$
declare r record;
begin
  for r in
    select a.id
      from public.ai_agents a
      join public.organizations o on o.id = a.organization_id
      join public.ai_agent_versions v on v.id = a.published_version_id
     where o.slug like 'fralib-tenant-%'
       and a.archived_at is null
       and v.system_prompt like '%CONVERSA POR ETAPAS 20261222%'
       and (v.system_prompt not like '%FATO REAL PRIMEIRO 20261222%' or v.status <> 'published')
  loop
    perform public.sdr_ab_publicar_prompt_fato(r.id);
  end loop;
end $$;

-- 4. Provisionamento do clone B ----------------------------------------------
create or replace function public.sdr_ab_ensure_org(
  p_organization_id uuid,
  p_campaign_id uuid,
  p_tenant_id integer
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_config jsonb;
  v_existente jsonb;
  v_agent_a uuid;
  v_agent_b uuid;
  v_version_a public.ai_agent_versions%rowtype;
  v_agent_row public.ai_agents%rowtype;
  v_prompt_a text;
  v_prompt_b text;
  v_version_b uuid;
begin
  if p_tenant_id = 2 then return null; end if;
  select config into v_config
    from public.prospecting_campaigns
   where organization_id = p_organization_id and id = p_campaign_id
   for update;
  if not found then return null; end if;
  v_existente := v_config -> 'experimento_sdr';
  if v_existente is not null and v_existente ? 'agent_id_b' then
    return v_existente;
  end if;
  begin
    v_agent_a := nullif(v_config ->> 'agent_id', '')::uuid;
  exception when others then
    return null;
  end;
  if v_agent_a is null then return null; end if;
  select * into v_agent_row from public.ai_agents
   where id = v_agent_a and organization_id = p_organization_id and archived_at is null;
  if not found or v_agent_row.published_version_id is null then return null; end if;
  select * into v_version_a from public.ai_agent_versions
   where id = v_agent_row.published_version_id and organization_id = p_organization_id;
  if not found then return null; end if;
  -- So clona SDR de venda de sites por etapas; campanha generica fica fora.
  if v_version_a.system_prompt not like '%CONVERSA POR ETAPAS 20261222%' then
    return null;
  end if;
  if v_version_a.system_prompt not like '%FATO REAL PRIMEIRO 20261222%'
     or v_version_a.status <> 'published' then
    perform public.sdr_ab_publicar_prompt_fato(v_agent_a);
    select * into v_agent_row from public.ai_agents where id = v_agent_a;
    select * into v_version_a from public.ai_agent_versions
     where id = v_agent_row.published_version_id;
  end if;
  v_prompt_a := v_version_a.system_prompt;
  v_prompt_b := public.sdr_ab_prompt_b(v_prompt_a);

  -- Reutiliza clone B da mesma origem/versao; se o A mudou, cria novo.
  select a.id into v_agent_b
    from public.ai_agents a
   where a.organization_id = p_organization_id
     and a.archived_at is null
     and a.config -> 'experimento_sdr' ->> 'origem_agent_id' = v_agent_a::text
     and a.config -> 'experimento_sdr' ->> 'origem_version_id' = v_version_a.id::text
   order by a.created_at desc
   limit 1;

  if v_agent_b is null then
    insert into public.ai_agents (
      organization_id, name, description, is_active, is_default, model,
      system_prompt, config, guardrails, active_kb_version_id, created_by,
      priority, kind, operation_mode, channel
    ) values (
      p_organization_id,
      left(v_agent_row.name, 80) || ' [A/B B]',
      'Clone B do teste A/B SDR 20261222 (decisao sem risco). Fora do roteador do numero.',
      true, false, v_agent_row.model, v_prompt_b,
      coalesce(v_agent_row.config, '{}'::jsonb) || jsonb_build_object(
        'experimento_sdr', jsonb_build_object(
          'experimento', 'sdr_ab_saturacao_20261222',
          'variante', 'B',
          'origem_agent_id', v_agent_a::text,
          'origem_version_id', v_version_a.id::text
        )
      ),
      v_agent_row.guardrails, v_agent_row.active_kb_version_id, v_agent_row.created_by,
      -100, v_agent_row.kind, v_agent_row.operation_mode, v_agent_row.channel
    ) returning id into v_agent_b;

    insert into public.ai_agent_versions (
      organization_id, agent_id, version_number, system_prompt, provider, model,
      credential_id, tool_ids, trigger_config, channel_session_id, max_steps,
      token_budget, cost_budget_cents, history_message_window, history_token_window,
      handoff_keywords, handoff_tool_enabled, status, published_at, created_by,
      followup, multimodal_input, video_frames_enabled, split_messages,
      split_max_chars, cases_enabled, operator_enabled, operator_model,
      operator_tool_ids, pipeline_ids, knowledge_source_ids, provisioning_origin,
      proposal_ai_draft_enabled, handoff_legal_enabled, voz_enabled, voz_quando,
      reply_min_interval_ms, skill_names, image_vision_enabled, reserve_provider,
      reserve_model, inbound_debounce_ms
    ) values (
      p_organization_id, v_agent_b, 1, v_prompt_b, v_version_a.provider, v_version_a.model,
      v_version_a.credential_id, v_version_a.tool_ids,
      jsonb_build_object('events', jsonb_build_array('message'), 'filters',
        jsonb_build_object('ignore_groups', true, 'ignore_self', true,
          'keyword_regex', null, 'business_hours', null),
        'concurrency', 'one_per_conversation'),
      null, v_version_a.max_steps, v_version_a.token_budget, v_version_a.cost_budget_cents,
      v_version_a.history_message_window, v_version_a.history_token_window,
      v_version_a.handoff_keywords, v_version_a.handoff_tool_enabled, 'published', now(),
      v_version_a.created_by,
      jsonb_set(coalesce(v_version_a.followup, '{}'::jsonb), '{flow_pointer_ids}', '[]'::jsonb, true),
      v_version_a.multimodal_input, v_version_a.video_frames_enabled, v_version_a.split_messages,
      v_version_a.split_max_chars, v_version_a.cases_enabled, v_version_a.operator_enabled,
      v_version_a.operator_model, v_version_a.operator_tool_ids, v_version_a.pipeline_ids,
      v_version_a.knowledge_source_ids, v_version_a.provisioning_origin,
      v_version_a.proposal_ai_draft_enabled, v_version_a.handoff_legal_enabled,
      v_version_a.voz_enabled, v_version_a.voz_quando, v_version_a.reply_min_interval_ms,
      v_version_a.skill_names, v_version_a.image_vision_enabled, v_version_a.reserve_provider,
      v_version_a.reserve_model, v_version_a.inbound_debounce_ms
    ) returning id into v_version_b;

    update public.ai_agents set published_version_id = v_version_b, updated_at = now()
     where id = v_agent_b;
  end if;

  v_existente := jsonb_build_object('ativo', true, 'agent_id_b', v_agent_b::text, 'pct_b', 50);
  update public.prospecting_campaigns
     set config = coalesce(config, '{}'::jsonb) || jsonb_build_object('experimento_sdr', v_existente),
         updated_at = now()
   where organization_id = p_organization_id and id = p_campaign_id;
  return v_existente;
end;
$$;
revoke execute on function public.sdr_ab_ensure_org(uuid, uuid, integer) from public, anon, authenticated;

-- 5. Registro de alocacao/eventos ---------------------------------------------
create or replace function public.sdr_ab_registrar_evento(
  p_assignment public.sdr_experiment_assignments,
  p_event_type text,
  p_metadata jsonb default '{}'::jsonb
) returns void language plpgsql security definer set search_path = public as $$
begin
  insert into public.sdr_experiment_events (
    experiment, organization_id, tenant_id, assignment_id, contact_id, lead_id,
    conversation_id, variant, event_type, metadata
  ) values (
    p_assignment.experiment, p_assignment.organization_id, p_assignment.tenant_id,
    p_assignment.id, p_assignment.contact_id, p_assignment.lead_id,
    p_assignment.conversation_id, p_assignment.variant, p_event_type,
    coalesce(p_metadata, '{}'::jsonb)
  ) on conflict do nothing;
end;
$$;
revoke execute on function public.sdr_ab_registrar_evento(public.sdr_experiment_assignments, text, jsonb) from public, anon, authenticated;

create or replace function public.sdr_ab_queue_before_insert()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_config jsonb;
  v_exp jsonb;
  v_agent_a uuid;
  v_agent_b uuid;
  v_variant text;
  v_excluded text;
  v_assignment public.sdr_experiment_assignments%rowtype;
begin
  if new.origin <> 'site_gerado' or new.tenant_id = 2 or new.campaign_id is null then
    return new;
  end if;
  select config into v_config from public.prospecting_campaigns
   where organization_id = new.organization_id and id = new.campaign_id;
  v_exp := v_config -> 'experimento_sdr';
  if v_exp is null or (v_exp ->> 'ativo')::boolean is not true then return new; end if;
  begin
    v_agent_a := nullif(v_config ->> 'agent_id', '')::uuid;
    v_agent_b := nullif(v_exp ->> 'agent_id_b', '')::uuid;
  exception when others then return new;
  end;
  if new.agent_id is null or new.agent_id not in (v_agent_a, v_agent_b) then return new; end if;

  -- Conversa ja existente com mensagens foi exposta ao A: forca A e exclui
  -- da leitura, para o B nao contaminar quem ja estava no script antigo.
  if new.finalidade = 'abordagem_inicial' and new.contact_id is not null and exists (
    select 1 from public.conversations c
     join public.messages m on m.conversation_id = c.id
    where c.organization_id = new.organization_id and c.contact_id = new.contact_id
  ) then
    v_excluded := 'conversa_existente';
    new.agent_id := v_agent_a;
  end if;
  v_variant := case when new.agent_id = v_agent_b then 'B' else 'A' end;

  insert into public.sdr_experiment_assignments (
    experiment, organization_id, tenant_id, campaign_id, contact_id, lead_id,
    conversation_id, variant, agent_id, excluded_reason
  ) values (
    'sdr_ab_saturacao_20261222', new.organization_id, new.tenant_id, new.campaign_id,
    new.contact_id, new.lead_id, new.conversation_id, v_variant, new.agent_id, v_excluded
  )
  on conflict (experiment, organization_id, coalesce(contact_id::text, lead_id))
  do update set conversation_id = coalesce(excluded.conversation_id, public.sdr_experiment_assignments.conversation_id),
                updated_at = now()
  returning * into v_assignment;

  -- Follow-up herda o braco da alocacao, mesmo se o enqueue vier torto.
  if new.finalidade = 'followup' and v_assignment.agent_id is not null then
    new.agent_id := v_assignment.agent_id;
  end if;
  return new;
end;
$$;

drop trigger if exists sdr_ab_queue_before_insert on public.prospecting_queue_items;
create trigger sdr_ab_queue_before_insert
  before insert on public.prospecting_queue_items
  for each row execute function public.sdr_ab_queue_before_insert();

create or replace function public.sdr_ab_queue_after_update()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_assignment public.sdr_experiment_assignments%rowtype;
  v_fatos jsonb;
  v_tipo text;
begin
  if new.status <> 'sent' or old.status = 'sent' then return new; end if;
  select * into v_assignment from public.sdr_experiment_assignments
   where experiment = 'sdr_ab_saturacao_20261222'
     and organization_id = new.organization_id
     and coalesce(contact_id::text, lead_id) = coalesce(new.contact_id::text, new.lead_id)
   limit 1;
  if not found then return new; end if;
  if new.conversation_id is not null and v_assignment.conversation_id is null then
    update public.sdr_experiment_assignments
       set conversation_id = new.conversation_id, updated_at = now()
     where id = v_assignment.id;
    v_assignment.conversation_id := new.conversation_id;
  end if;
  perform public.sdr_ab_registrar_evento(v_assignment,
    case when new.finalidade = 'followup' then 'followup_sent' else 'initial_sent' end,
    jsonb_build_object('queue_item_id', new.id, 'site_url', new.site_url));
  select custom_fields -> 'angulo_sdr' -> 'fatos_citados' into v_fatos
    from public.crm_leads
   where organization_id = new.organization_id and id::text = new.lead_id
   limit 1;
  if v_fatos is not null and jsonb_typeof(v_fatos) = 'array' then
    for v_tipo in select jsonb_array_elements_text(v_fatos) loop
      perform public.sdr_ab_registrar_evento(v_assignment, 'fato_' || v_tipo);
    end loop;
    if exists (select 1 from jsonb_array_elements_text(v_fatos) x where x <> 'nome') then
      perform public.sdr_ab_registrar_evento(v_assignment, 'fato_citado');
    end if;
    if jsonb_array_length(v_fatos) >= 3 then
      perform public.sdr_ab_registrar_evento(v_assignment, 'fato_completo');
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists sdr_ab_queue_after_update on public.prospecting_queue_items;
create trigger sdr_ab_queue_after_update
  after update of status on public.prospecting_queue_items
  for each row execute function public.sdr_ab_queue_after_update();

create or replace function public.sdr_ab_message_after_insert()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_assignment public.sdr_experiment_assignments%rowtype;
  v_lead public.crm_leads%rowtype;
  v_body text := coalesce(new.body, '');
  v_lower text := lower(coalesce(new.body, ''));
  v_fato_pos integer;
  v_site_pos integer;
begin
  select * into v_assignment from public.sdr_experiment_assignments
   where experiment = 'sdr_ab_saturacao_20261222'
     and organization_id = new.organization_id
     and contact_id = new.contact_id
   order by created_at desc limit 1;
  if not found then return new; end if;
  if v_assignment.conversation_id is null then
    update public.sdr_experiment_assignments
       set conversation_id = new.conversation_id, updated_at = now()
     where id = v_assignment.id;
    v_assignment.conversation_id := new.conversation_id;
  end if;
  select * into v_lead from public.crm_leads
   where organization_id = new.organization_id and id::text = v_assignment.lead_id
   limit 1;

  if new.direction = 'outbound' then
    if v_body like '%http%' then
      perform public.sdr_ab_registrar_evento(v_assignment, 'link_enviado');
    end if;
    if v_lower ~ 'r\$ ?(1\.497|1\.197|997|497)' then
      perform public.sdr_ab_registrar_evento(v_assignment, 'preco_apresentado');
    end if;
    if v_lower like '%concorrente%' and coalesce((v_lead.custom_fields ->> 'concorrente_conferido')::boolean, false) is not true then
      perform public.sdr_ab_registrar_evento(v_assignment, 'concorrente_sem_prova');
    end if;
    -- Fato citado na mensagem: nome/cidade/segmento/nota/reviews do card.
    if v_lead.title is not null and v_lower like '%' || lower(v_lead.title) || '%' then
      perform public.sdr_ab_registrar_evento(v_assignment, 'fato_nome');
    end if;
    if nullif(v_lead.custom_fields ->> 'cidade', '') is not null
       and length(v_lead.custom_fields ->> 'cidade') > 2
       and v_lower like '%' || lower(split_part(v_lead.custom_fields ->> 'cidade', ',', -1)) || '%' then
      perform public.sdr_ab_registrar_evento(v_assignment, 'fato_cidade');
      perform public.sdr_ab_registrar_evento(v_assignment, 'fato_citado');
    end if;
    if nullif(v_lead.custom_fields ->> 'segmento', '') is not null
       and v_lower like '%' || lower(v_lead.custom_fields ->> 'segmento') || '%' then
      perform public.sdr_ab_registrar_evento(v_assignment, 'fato_segmento');
      perform public.sdr_ab_registrar_evento(v_assignment, 'fato_citado');
    end if;
    if nullif(v_lead.custom_fields ->> 'avaliacao', '') is not null
       and v_body like '%' || (v_lead.custom_fields ->> 'avaliacao') || '%' then
      perform public.sdr_ab_registrar_evento(v_assignment, 'fato_nota');
      perform public.sdr_ab_registrar_evento(v_assignment, 'fato_citado');
    end if;
    if nullif(v_lead.custom_fields ->> 'qtd_avaliacoes', '') is not null
       and v_body like '%' || (v_lead.custom_fields ->> 'qtd_avaliacoes') || '%' then
      perform public.sdr_ab_registrar_evento(v_assignment, 'fato_reviews');
      perform public.sdr_ab_registrar_evento(v_assignment, 'fato_citado');
    end if;
    v_fato_pos := least(
      nullif(position(lower(coalesce(v_lead.title, chr(1))) in v_lower), 0),
      nullif(position(lower(coalesce(v_lead.custom_fields ->> 'segmento', chr(1))) in v_lower), 0),
      nullif(position(lower(coalesce(v_lead.custom_fields ->> 'avaliacao', chr(1))) in v_body), 0)
    );
    v_site_pos := nullif(least(
      nullif(position('site' in v_lower), 0),
      nullif(position('concorrente' in v_lower), 0),
      nullif(position('http' in v_lower), 0)
    ), 0);
    if v_fato_pos is not null and (v_site_pos is null or v_fato_pos < v_site_pos) then
      perform public.sdr_ab_registrar_evento(v_assignment, 'fato_antes_site');
    end if;
  elsif new.direction = 'inbound' then
    perform public.sdr_ab_registrar_evento(v_assignment, 'replied');
    if v_lower ~ '(digite [0-9]|menu|hor[aá]rio de atendimento|fora do hor[aá]rio|atendimento autom[aá]tico)' then
      perform public.sdr_ab_registrar_evento(v_assignment, 'robo');
    end if;
    if v_lower ~ '(sou a recepcionista|sou recepcionista|n[aã]o sou o respons[aá]vel|sou funcion[aá]ri|sou consultora|sou vendedora|sou assistente)' then
      perform public.sdr_ab_registrar_evento(v_assignment, 'atendente');
    end if;
    if v_lower ~ '(sou eu|eu sou o dono|eu sou a dona|sou o respons[aá]vel|sou a respons[aá]vel|meu nome [ée]|pode falar comigo)' then
      perform public.sdr_ab_registrar_evento(v_assignment, 'decisor_confirmado');
    end if;
    if v_lower ~ '(pode mandar|pode mostrar|manda o link|quero ver|pode enviar|sim,? pode|claro,? pode)'
       and exists (
         select 1 from public.messages m
          where m.conversation_id = new.conversation_id and m.direction = 'outbound'
            and lower(coalesce(m.body, '')) ~ '(posso te (mostrar|mandar|enviar)|quer que eu (mande|mostre|envie))'
       ) then
      perform public.sdr_ab_registrar_evento(v_assignment, 'autorizou_link');
      perform public.sdr_ab_registrar_evento(v_assignment, 'decisor_confirmado');
    end if;
    if v_lower ~ '(quanto custa|qual (o )?pre[çc]o|qual (o )?valor|quanto fica|quanto [ée])' then
      perform public.sdr_ab_registrar_evento(v_assignment, 'preco_perguntado');
    end if;
    if exists (select 1 from public.sdr_experiment_events e
                where e.assignment_id = v_assignment.id and e.event_type = 'link_enviado') then
      if v_lower ~ '(gostei|ficou (bom|bonito|legal)|muito bom|adorei|perfeito)' then
        perform public.sdr_ab_registrar_evento(v_assignment, 'feedback_positivo');
      elsif v_lower ~ '(n[aã]o gostei|ficou ruim|n[aã]o ficou bom|horr[ií]vel)' then
        perform public.sdr_ab_registrar_evento(v_assignment, 'feedback_negativo');
      elsif v_lower ~ '(vou (ver|olhar|analisar)|depois eu vejo|recebi)' then
        perform public.sdr_ab_registrar_evento(v_assignment, 'feedback_neutro');
      end if;
    end if;
    if v_lower ~ '(fechado|pode fazer|aceito|vamos fechar|quero fechar|manda o contrato)' then
      perform public.sdr_ab_registrar_evento(v_assignment, 'fechamento_iniciado');
    end if;
    if v_lower ~ '(para de mandar|pare de mandar|n[aã]o quero mais mensagens|remover meu n[uú]mero|descadastrar)' then
      perform public.sdr_ab_registrar_evento(v_assignment, 'optout');
    elsif v_lower ~ '(n[aã]o tenho interesse|n[aã]o quero|n[aã]o precisa|sem interesse)' then
      perform public.sdr_ab_registrar_evento(v_assignment, 'recusou');
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists sdr_ab_message_after_insert on public.messages;
create trigger sdr_ab_message_after_insert
  after insert on public.messages
  for each row execute function public.sdr_ab_message_after_insert();

create or replace function public.sdr_ab_lead_after_update()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_assignment public.sdr_experiment_assignments%rowtype;
begin
  if new.status = old.status or new.status not in ('won','lost') then return new; end if;
  select * into v_assignment from public.sdr_experiment_assignments
   where experiment = 'sdr_ab_saturacao_20261222'
     and organization_id = new.organization_id and lead_id = new.id::text
   limit 1;
  if not found then return new; end if;
  perform public.sdr_ab_registrar_evento(v_assignment,
    case when new.status = 'won' then 'fechado_ganho' else 'fechado_perdido' end);
  return new;
end;
$$;

drop trigger if exists sdr_ab_lead_after_update on public.crm_leads;
create trigger sdr_ab_lead_after_update
  after update of status on public.crm_leads
  for each row execute function public.sdr_ab_lead_after_update();

-- 6. Relatorio -----------------------------------------------------------------
create or replace view public.sdr_ab_relatorio as
select
  a.tenant_id,
  a.variant,
  count(distinct a.id) as alocados,
  count(distinct a.id) filter (where e.event_type = 'initial_sent') as abordados,
  count(distinct a.id) filter (where e.event_type = 'replied') as responderam,
  count(distinct a.id) filter (where e.event_type = 'robo') as robo,
  count(distinct a.id) filter (where e.event_type = 'atendente') as atendente,
  count(distinct a.id) filter (where e.event_type = 'decisor_confirmado') as decisor,
  count(distinct a.id) filter (where e.event_type = 'fato_citado') as fato_citado,
  count(distinct a.id) filter (where e.event_type = 'fato_antes_site') as fato_antes_site,
  count(distinct a.id) filter (where e.event_type = 'fato_completo') as fato_completo,
  count(distinct a.id) filter (where e.event_type = 'concorrente_sem_prova') as concorrente_sem_prova,
  count(distinct a.id) filter (where e.event_type = 'autorizou_link') as autorizou_link,
  count(distinct a.id) filter (where e.event_type = 'link_enviado') as link_enviado,
  count(distinct a.id) filter (where e.event_type = 'feedback_positivo') as feedback_positivo,
  count(distinct a.id) filter (where e.event_type = 'feedback_neutro') as feedback_neutro,
  count(distinct a.id) filter (where e.event_type = 'feedback_negativo') as feedback_negativo,
  count(distinct a.id) filter (where e.event_type = 'preco_perguntado') as preco_perguntado,
  count(distinct a.id) filter (where e.event_type = 'preco_apresentado') as preco_apresentado,
  count(distinct a.id) filter (where e.event_type = 'fechamento_iniciado') as fechamento_iniciado,
  count(distinct a.id) filter (where e.event_type = 'fechado_ganho') as fechado_ganho,
  count(distinct a.id) filter (where e.event_type = 'fechado_perdido') as fechado_perdido,
  count(distinct a.id) filter (where e.event_type = 'recusou') as recusou,
  count(distinct a.id) filter (where e.event_type = 'optout') as optout,
  round(count(distinct a.id) filter (where e.event_type = 'fato_citado')::numeric
        / nullif(count(distinct a.id) filter (where e.event_type = 'initial_sent'), 0), 3) as fato_citado_por_abordado,
  round(count(distinct a.id) filter (where e.event_type = 'autorizou_link')::numeric
        / nullif(count(distinct a.id) filter (where e.event_type = 'decisor_confirmado'), 0), 3) as autoriza_por_decisor
from public.sdr_experiment_assignments a
left join public.sdr_experiment_events e on e.assignment_id = a.id
where a.experiment = 'sdr_ab_saturacao_20261222'
  and a.excluded_reason is null
group by a.tenant_id, a.variant;

revoke all on public.sdr_ab_relatorio from public, anon, authenticated;
