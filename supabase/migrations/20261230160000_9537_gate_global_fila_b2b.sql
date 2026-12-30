-- manifest: gate global da Fila B2B — infinity proibido em next_send_at, motivo obrigatório em status terminal, site_gerado só com site publicado na fonte única (site_url do item), evento deferred; cura os itens já estacionados sem motivo
-- ---------------------------------------------------------------------------
-- 9537 (30/dez/2026): medido tenant 6 com 29 sites publicados sem
-- abordagem e 282 leads em pendente_wpp em 32 tenants, sem motivo gravado.
-- O código (mesmo PR) fecha a porta; esta migration cura o estoque e
-- barra a repetição no banco, para todo tenant:
--  1. item pending com next_send_at='infinity' volta a ser elegível em
--     24h com motivo (sem rajada: janela/teto/cadência do tick mandam);
--  2. site_gerado pending sem site_url ganha o site do card quando ele
--     existe (fonte única passa a ser o item); sem site em lugar nenhum,
--     falha visível com motivo, nunca espera eterna;
--  3. constraints novas NOT VALID: valem para linha nova/alterada sem
--     travar a atualização por estoque antigo fora da régua;
--  4. evento 'deferred' entra no vocabulário (adiamento com motivo).
-- Idempotente: rodar de novo não muda nada.
-- ---------------------------------------------------------------------------

update public.prospecting_queue_items
   set next_send_at = now() + interval '24 hours',
       last_error = 'adiamento_infinito_corrigido',
       updated_at = now()
 where status = 'pending'
   and next_send_at = 'infinity'::timestamptz;

update public.prospecting_queue_items q
   set site_url = nullif(trim(l.custom_fields->>'site_url'), ''),
       updated_at = now()
  from public.crm_leads l
 where l.organization_id = q.organization_id
   and l.id::text = q.lead_id
   and q.origin = 'site_gerado'
   and q.status in ('pending', 'reserved')
   and nullif(trim(coalesce(q.site_url, '')), '') is null
   and nullif(trim(coalesce(l.custom_fields->>'site_url', '')), '') is not null;

update public.prospecting_queue_items
   set status = 'failed',
       last_error = 'site_url_ausente',
       updated_at = now()
 where origin = 'site_gerado'
   and status = 'pending'
   and nullif(trim(coalesce(texto_fixo, '')), '') is null
   and nullif(trim(coalesce(site_url, '')), '') is null;

alter table public.prospecting_queue_events
  drop constraint if exists prospecting_queue_events_event_type_check;
alter table public.prospecting_queue_events
  add constraint prospecting_queue_events_event_type_check
    check (event_type in (
      'created', 'legal_basis_registered', 'reserved', 'sent', 'failed',
      'blocked_lgpd', 'optout', 'revoked', 'cancelled', 'deferred',
      'ponte_kanban_enviada', 'ponte_kanban_falhou'
    ));

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'prospecting_queue_items_next_send_finito') then
    alter table public.prospecting_queue_items
      add constraint prospecting_queue_items_next_send_finito
      check (next_send_at is null or (next_send_at > '-infinity'::timestamptz and next_send_at < 'infinity'::timestamptz))
      not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'prospecting_queue_items_site_gerado_com_site') then
    alter table public.prospecting_queue_items
      add constraint prospecting_queue_items_site_gerado_com_site
      check (origin <> 'site_gerado' or nullif(trim(coalesce(texto_fixo, '')), '') is not null or nullif(trim(coalesce(site_url, '')), '') is not null)
      not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'prospecting_queue_items_terminal_com_motivo') then
    alter table public.prospecting_queue_items
      add constraint prospecting_queue_items_terminal_com_motivo
      check (status not in ('failed', 'cancelled', 'blocked_lgpd', 'optout')
             or nullif(trim(coalesce(last_error, '')), '') is not null)
      not valid;
  end if;
end $$;
