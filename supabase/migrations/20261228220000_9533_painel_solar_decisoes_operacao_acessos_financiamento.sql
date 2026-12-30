-- manifest: painel solar (produto solar separado): tabelas solar_decisoes, solar_operacao_mensagens, solar_acessos_externos (+registros) e solar_financiamentos (+eventos), todas com RLS por organization_id; senha de acesso externo cifrada em bytea e fora do grant de leitura do authenticated; chat da operação na publicação realtime.
-- =============================================================================
-- Migration 9533: camada do painel solar
-- =============================================================================
--
-- Por que tabela nova e não `agent_inbox_items` para as decisões: aquela
-- tabela é a Central de avisos (kind/severity/title/body, organization_id
-- anulável, sem valor, sem prazo, sem quem decidiu e sem FK para o lead).
-- Decisão por botão precisa de tipo fechado, valor, prazo, status de
-- aprovação e trilha de quem decidiu — evoluir a Central misturaria aviso
-- com autorização. Tabela própria, RLS por organization_id no padrão da
-- 9527: leitura por organização, escrita a partir de `agent` (acessos
-- externos: só `manager`, porque guardam credencial de sistema de terceiro).
--
-- Permissões do agente e regras de visita NÃO ganham tabela: moram em
-- `organizations.settings.solar` (jsonb), lidas por lib/solar/permissoes.ts
-- e lib/solar/agenda.ts.
--
-- Idempotente: pode rodar de novo sem duplicar tabela, policy ou grant.

-- 1. Decisões por botão ------------------------------------------------------
create table if not exists public.solar_decisoes (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  tipo text not null check (tipo in ('desconto', 'visita', 'assumir_conversa', 'outro')),
  titulo text not null,
  descricao text null,
  lead_id uuid null references public.crm_leads(id) on delete set null,
  conversation_id uuid null references public.conversations(id) on delete set null,
  valor_cents bigint null,
  prazo timestamptz null,
  status text not null default 'pendente'
    check (status in ('pendente', 'aprovada', 'recusada', 'vencida')),
  criado_por_kind text not null default 'agente'
    check (criado_por_kind in ('agente', 'humano', 'operacao')),
  decidido_por_user_id uuid null,
  decidido_em timestamptz null,
  motivo_decisao text null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists solar_decisoes_org_status_idx
  on public.solar_decisoes (organization_id, status, prazo);
create index if not exists solar_decisoes_lead_idx
  on public.solar_decisoes (lead_id) where lead_id is not null;

-- 2. Chat com a operação (bidirecional, por empresa) -------------------------
create table if not exists public.solar_operacao_mensagens (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  autor_kind text not null check (autor_kind in ('empresa', 'operacao')),
  autor_user_id uuid null,
  corpo text not null check (char_length(corpo) between 1 and 4000),
  lida_em timestamptz null,
  created_at timestamptz not null default now()
);
create index if not exists solar_operacao_mensagens_org_idx
  on public.solar_operacao_mensagens (organization_id, created_at);

-- 3. Acessos a sistemas externos (i.Sales/portais) ---------------------------
-- A senha nasce cifrada (AES-256-GCM, lib/crypto/aes_gcm.ts — o mesmo padrão
-- das credenciais de IA) e NUNCA volta para o frontend: o grant de leitura
-- do `authenticated` não inclui as colunas da senha, então nem pelo
-- PostgREST direto ela sai. Revogar apaga a senha (constraint abaixo).
create table if not exists public.solar_acessos_externos (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  sistema text not null,
  rotulo text null,
  url text null,
  usuario text not null,
  senha_encrypted bytea null,
  senha_iv bytea null,
  senha_tag bytea null,
  senha_last4 text null,
  status text not null default 'pendente'
    check (status in ('pendente', 'conectado', 'revogado')),
  criado_por_user_id uuid null,
  revogado_por_user_id uuid null,
  revogado_em timestamptz null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint solar_acessos_revogado_sem_senha
    check (status <> 'revogado' or senha_encrypted is null)
);
create index if not exists solar_acessos_externos_org_idx
  on public.solar_acessos_externos (organization_id, status);

create table if not exists public.solar_acessos_externos_registros (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  acesso_id uuid not null references public.solar_acessos_externos(id) on delete cascade,
  quem_user_id uuid null,
  quem_kind text not null check (quem_kind in ('operacao', 'empresa', 'sistema')),
  o_que text not null check (o_que in ('cadastrou', 'conectou', 'usou', 'revogou', 'falhou')),
  detalhe text null,
  created_at timestamptz not null default now()
);
create index if not exists solar_acessos_registros_org_idx
  on public.solar_acessos_externos_registros (organization_id, acesso_id, created_at);

-- 4. Financiamento por lead --------------------------------------------------
create table if not exists public.solar_financiamentos (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  lead_id uuid null references public.crm_leads(id) on delete set null,
  contact_id uuid null references public.contacts(id) on delete set null,
  portal text not null,
  status text not null default 'a_subir'
    check (status in ('a_subir', 'enviado', 'em_analise', 'aprovado', 'recusado', 'assinado', 'cancelado')),
  protocolo text null,
  valor_cents bigint null,
  parcela_cents bigint null,
  parcelas integer null check (parcelas is null or parcelas between 1 and 360),
  motivo_negativa text null,
  enviado_em timestamptz null,
  decidido_em timestamptz null,
  criado_por_user_id uuid null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists solar_financiamentos_org_status_idx
  on public.solar_financiamentos (organization_id, status, updated_at);
create index if not exists solar_financiamentos_lead_idx
  on public.solar_financiamentos (lead_id) where lead_id is not null;

create table if not exists public.solar_financiamentos_eventos (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  financiamento_id uuid not null references public.solar_financiamentos(id) on delete cascade,
  status_anterior text null,
  status_novo text not null,
  ator_user_id uuid null,
  motivo text null,
  created_at timestamptz not null default now()
);
create index if not exists solar_financiamentos_eventos_idx
  on public.solar_financiamentos_eventos (financiamento_id, created_at);

-- 5. RLS + grants ------------------------------------------------------------
alter table public.solar_decisoes enable row level security;
alter table public.solar_operacao_mensagens enable row level security;
alter table public.solar_acessos_externos enable row level security;
alter table public.solar_acessos_externos_registros enable row level security;
alter table public.solar_financiamentos enable row level security;
alter table public.solar_financiamentos_eventos enable row level security;

drop policy if exists tenant_isolation_solar_decisoes_select on public.solar_decisoes;
drop policy if exists tenant_isolation_solar_decisoes_write on public.solar_decisoes;
create policy tenant_isolation_solar_decisoes_select on public.solar_decisoes
  for select using (organization_id in (select fn_user_org_ids()));
create policy tenant_isolation_solar_decisoes_write on public.solar_decisoes
  for all using (organization_id in (select fn_user_org_ids()) and fn_role_at_least(organization_id, 'agent'))
  with check (organization_id in (select fn_user_org_ids()) and fn_role_at_least(organization_id, 'agent'));

drop policy if exists tenant_isolation_solar_operacao_mensagens_select on public.solar_operacao_mensagens;
drop policy if exists tenant_isolation_solar_operacao_mensagens_write on public.solar_operacao_mensagens;
create policy tenant_isolation_solar_operacao_mensagens_select on public.solar_operacao_mensagens
  for select using (organization_id in (select fn_user_org_ids()));
create policy tenant_isolation_solar_operacao_mensagens_write on public.solar_operacao_mensagens
  for all using (organization_id in (select fn_user_org_ids()) and fn_role_at_least(organization_id, 'agent'))
  with check (organization_id in (select fn_user_org_ids()) and fn_role_at_least(organization_id, 'agent'));

-- Acesso externo guarda credencial: só manager lê e escreve pela RLS. A API
-- usa service role com filtro manual de organization_id, como o resto.
drop policy if exists tenant_isolation_solar_acessos_externos_select on public.solar_acessos_externos;
drop policy if exists tenant_isolation_solar_acessos_externos_write on public.solar_acessos_externos;
create policy tenant_isolation_solar_acessos_externos_select on public.solar_acessos_externos
  for select using (organization_id in (select fn_user_org_ids()) and fn_role_at_least(organization_id, 'manager'));
create policy tenant_isolation_solar_acessos_externos_write on public.solar_acessos_externos
  for all using (organization_id in (select fn_user_org_ids()) and fn_role_at_least(organization_id, 'manager'))
  with check (organization_id in (select fn_user_org_ids()) and fn_role_at_least(organization_id, 'manager'));

drop policy if exists tenant_isolation_solar_acessos_registros_select on public.solar_acessos_externos_registros;
drop policy if exists tenant_isolation_solar_acessos_registros_write on public.solar_acessos_externos_registros;
create policy tenant_isolation_solar_acessos_registros_select on public.solar_acessos_externos_registros
  for select using (organization_id in (select fn_user_org_ids()) and fn_role_at_least(organization_id, 'manager'));
create policy tenant_isolation_solar_acessos_registros_write on public.solar_acessos_externos_registros
  for all using (organization_id in (select fn_user_org_ids()) and fn_role_at_least(organization_id, 'manager'))
  with check (organization_id in (select fn_user_org_ids()) and fn_role_at_least(organization_id, 'manager'));

drop policy if exists tenant_isolation_solar_financiamentos_select on public.solar_financiamentos;
drop policy if exists tenant_isolation_solar_financiamentos_write on public.solar_financiamentos;
create policy tenant_isolation_solar_financiamentos_select on public.solar_financiamentos
  for select using (organization_id in (select fn_user_org_ids()));
create policy tenant_isolation_solar_financiamentos_write on public.solar_financiamentos
  for all using (organization_id in (select fn_user_org_ids()) and fn_role_at_least(organization_id, 'agent'))
  with check (organization_id in (select fn_user_org_ids()) and fn_role_at_least(organization_id, 'agent'));

drop policy if exists tenant_isolation_solar_financiamentos_eventos_select on public.solar_financiamentos_eventos;
drop policy if exists tenant_isolation_solar_financiamentos_eventos_write on public.solar_financiamentos_eventos;
create policy tenant_isolation_solar_financiamentos_eventos_select on public.solar_financiamentos_eventos
  for select using (organization_id in (select fn_user_org_ids()));
create policy tenant_isolation_solar_financiamentos_eventos_write on public.solar_financiamentos_eventos
  for all using (organization_id in (select fn_user_org_ids()) and fn_role_at_least(organization_id, 'agent'))
  with check (organization_id in (select fn_user_org_ids()) and fn_role_at_least(organization_id, 'agent'));

revoke all on public.solar_decisoes from anon, public;
revoke all on public.solar_operacao_mensagens from anon, public;
revoke all on public.solar_acessos_externos from anon, public;
revoke all on public.solar_acessos_externos_registros from anon, public;
revoke all on public.solar_financiamentos from anon, public;
revoke all on public.solar_financiamentos_eventos from anon, public;

grant select, insert, update on public.solar_decisoes to authenticated, service_role;
grant select, insert, update on public.solar_operacao_mensagens to authenticated, service_role;
grant select, insert, update on public.solar_financiamentos to authenticated, service_role;
grant select, insert, update on public.solar_financiamentos_eventos to authenticated, service_role;
grant select, insert, update on public.solar_acessos_externos_registros to authenticated, service_role;

-- A senha cifrada fica fora do alcance do `authenticated`: grant por coluna,
-- só nas colunas seguras. Quem grava/lê a senha é a API (service role).
revoke all on public.solar_acessos_externos from authenticated;
grant select (id, organization_id, sistema, rotulo, url, usuario, senha_last4, status,
              criado_por_user_id, revogado_por_user_id, revogado_em, created_at, updated_at)
  on public.solar_acessos_externos to authenticated;
grant insert (id, organization_id, sistema, rotulo, url, usuario, status, criado_por_user_id)
  on public.solar_acessos_externos to authenticated;
grant update (sistema, rotulo, url, usuario, status, revogado_por_user_id, revogado_em, updated_at)
  on public.solar_acessos_externos to authenticated;
grant select, insert, update on public.solar_acessos_externos to service_role;

-- 6. Realtime do chat da operação e das decisões -----------------------------
-- Consumidor: app/app/solar/operacao e app/app/solar/decisoes assinam
-- postgres_changes filtrado por organization_id. Sem a tabela na
-- publicação, a tela só atualizaria no recarregar.
do $f$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (
      select 1 from pg_publication_tables
       where pubname = 'supabase_realtime' and schemaname = 'public'
         and tablename = 'solar_operacao_mensagens'
    ) then
      alter publication supabase_realtime add table public.solar_operacao_mensagens;
    end if;
    if not exists (
      select 1 from pg_publication_tables
       where pubname = 'supabase_realtime' and schemaname = 'public'
         and tablename = 'solar_decisoes'
    ) then
      alter publication supabase_realtime add table public.solar_decisoes;
    end if;
  end if;
end $f$;

-- 7. As três travas do suporte, DEPOIS das tabelas e dos grants --------------
do $f$
begin
  perform public.fn_aplicar_travas_de_suporte();
end $f$;
