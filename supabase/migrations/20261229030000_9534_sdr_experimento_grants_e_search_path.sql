-- manifest: experimento SDR (9532) — grant do servidor nas tabelas sdr_experiment_* e search_path fixo nas funções de prompt, para as cercas de grants/RLS/Security Advisor do CI
-- ---------------------------------------------------------------------------
-- 9534: as tabelas do experimento nasceram só do servidor (revoke de
-- anon/authenticated, RLS ligada, nenhuma policy), mas sem grant próprio do
-- service_role — a cerca de grants do apêndice reprova, e na Supabase da
-- nuvem a tabela nasceria inalcançável pela Data API. As funções de prompt
-- nasceram sem `set search_path`, que o Security Advisor aponta.
-- Idempotente: pode rodar de novo sem duplicar nada.
-- ---------------------------------------------------------------------------

grant select, insert, update on public.sdr_experiment_assignments to service_role;
grant select, insert, update on public.sdr_experiment_events to service_role;

alter function public.sdr_ab_prompt_fato(text) set search_path = '';
alter function public.sdr_ab_prompt_b(text) set search_path = '';
