-- manifest: LGPD do financiamento solar (redige protocolo e motivo na anonimização do contato) e hardening das funções de gatilho do experimento SDR
-- ---------------------------------------------------------------------------
-- 9535: `solar_financiamentos` tem FK para `contacts` — sem decisão escrita
-- a anonimização devolveria sucesso com protocolo do portal e motivo da
-- negativa (texto livre sobre a pessoa) ainda legíveis. A porta é a virada
-- de `is_anonymized` em `contacts`, por onde passam os dois caminhos de
-- anonimização. Valor, parcela, status e datas FICAM: são o registro
-- financeiro da proposta, mesmo molde de `orders`/`vendas_registradas`.
--
-- As quatro funções de gatilho do experimento SDR (9532) nasceram SECURITY
-- DEFINER executáveis por qualquer authenticated — gatilho não precisa de
-- EXECUTE para disparar, então revoga de todo mundo.
-- Idempotente: pode rodar de novo sem duplicar nada.
-- ---------------------------------------------------------------------------

create or replace function public.fn_solar_financiamento_do_contato_anonimizado()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.is_anonymized and not coalesce(old.is_anonymized, false) then
    update public.solar_financiamentos
       set protocolo = null,
           motivo_negativa = null,
           updated_at = now()
     where organization_id = new.organization_id
       and contact_id = new.id;
  end if;
  return null;
end;
$$;

revoke execute on function public.fn_solar_financiamento_do_contato_anonimizado() from public, anon, authenticated;

drop trigger if exists trg_solar_financiamento_do_contato_anonimizado on public.contacts;
create trigger trg_solar_financiamento_do_contato_anonimizado
  after update of is_anonymized on public.contacts
  for each row execute function public.fn_solar_financiamento_do_contato_anonimizado();

revoke execute on function public.sdr_ab_lead_after_update() from public, anon, authenticated;
revoke execute on function public.sdr_ab_message_after_insert() from public, anon, authenticated;
revoke execute on function public.sdr_ab_queue_after_update() from public, anon, authenticated;
revoke execute on function public.sdr_ab_queue_before_insert() from public, anon, authenticated;
