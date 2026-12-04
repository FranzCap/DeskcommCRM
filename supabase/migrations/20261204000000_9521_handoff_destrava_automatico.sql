-- 9521_handoff_destrava_automatico — o handoff expira sozinho (padrão 24 h),
-- com prazo próprio por número e aviso quando fica parado.
--
-- manifest: **O handoff humano expira sozinho: passado o prazo sem nenhum sinal humano, o bot volta sozinho — no cron de 5 em 5 min e no turno, quando uma mensagem nova chega depois do prazo (decisão do dono, dez/2026; o caso medido é Jocélio Garcia, esperando remarcação desde 30/nov porque ninguém devolveu a conversa e nenhum alerta disparou).** O prazo padrão é 24 h para quem nunca configurou; só o `null` explícito desliga. Coluna nova `channel_routing_policies.handoff_return_after_minutes` (nula = sem prazo próprio, herda a organização; 5 a 43200 = liga o prazo próprio do número), gravada por `fn_set_channel_handoff_return` com as mesmas guardas de `fn_set_channel_ai_wait` (gestor, suporte com escrita, MFA provada). A regra pura mora em `lib/escalacao/devolucao-automatica.ts` (`PRAZO_PADRAO_MINUTOS_DEVOLUCAO`); o aviso da Central sai por `avisarHandoffParado` (kind `other`, `ref_kind` `handoff_parado`, sem kind novo). Idempotente: `add column if not exists`, constraint em bloco DO com `if not exists`, `create or replace`. Espelho no `baseline.sql`, antes da VARREDURA anon.
--
-- Idempotente: `add column if not exists`, constraint em bloco DO com
-- `if not exists`, `create or replace`. Espelho no `baseline.sql`, antes da
-- VARREDURA anon.

alter table public.channel_routing_policies add column if not exists handoff_return_after_minutes integer;
comment on column public.channel_routing_policies.handoff_return_after_minutes is
  'Prazo próprio do NÚMERO para devolver ao agente a conversa que ficou com uma pessoa sem nenhum sinal dela, em minutos. NULL = sem prazo próprio, herda a organização (padrão 24 h). Inteiro entre 5 e 43200 (30 dias); valor inválido cai no prazo da organização.';
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'channel_routing_policies_handoff_return_after_minutes_check'
       and conrelid = 'public.channel_routing_policies'::regclass
  ) then
    alter table public.channel_routing_policies
      add constraint channel_routing_policies_handoff_return_after_minutes_check
      check (handoff_return_after_minutes is null or handoff_return_after_minutes between 5 and 43200);
  end if;
end;
$$;

create or replace function public.fn_set_channel_handoff_return(p_org uuid,p_channel uuid,p_minutes integer)
returns integer language plpgsql security definer set search_path=public as $$
begin
 if auth.uid() is null or not public.fn_role_at_least(p_org,'manager') or not public.fn_support_write_allowed(p_org)
 then raise exception 'routing_forbidden' using errcode='42501';end if;
 if not public.fn_session_mfa_proven() then raise exception 'routing_mfa_required' using errcode='42501';end if;
 if p_minutes is not null and (p_minutes<5 or p_minutes>43200) then
  raise exception 'routing_invalid_handoff_return' using errcode='22023';end if;
 update public.channel_routing_policies set handoff_return_after_minutes=p_minutes,updated_at=now()
  where organization_id=p_org and channel_session_id=p_channel;
 if not found then raise exception 'routing_channel_not_found' using errcode='P0002';end if;
 return p_minutes;
end;
$$;
revoke all on function public.fn_set_channel_handoff_return(uuid,uuid,integer) from public,anon;
grant execute on function public.fn_set_channel_handoff_return(uuid,uuid,integer) to authenticated;

notify pgrst, 'reload schema';
