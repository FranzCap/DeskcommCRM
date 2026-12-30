-- manifest: experimento SDR (9532) — revoga EXECUTE das quatro funções de gatilho de public/anon/authenticated (gatilho não precisa de EXECUTE para disparar), para as cercas de grants/Security Advisor do CI
-- ---------------------------------------------------------------------------
-- 9536: as quatro funções de gatilho do experimento SDR (9532) nasceram
-- SECURITY DEFINER executáveis por qualquer authenticated. Gatilho não
-- precisa de EXECUTE para disparar, então revoga de todo mundo.
-- Idempotente: pode rodar de novo sem duplicar nada.
-- (Mesma correção que o PR #83 carrega na 9535 junto do LGPD solar; aqui
-- entra sozinha, sem o solar, para fechar o CI vermelho da main. Quando o
-- #83 entrar, a 9535 reaplica os mesmos revokes sem efeito colateral.)
-- ---------------------------------------------------------------------------

revoke execute on function public.sdr_ab_lead_after_update() from public, anon, authenticated;
revoke execute on function public.sdr_ab_message_after_insert() from public, anon, authenticated;
revoke execute on function public.sdr_ab_queue_after_update() from public, anon, authenticated;
revoke execute on function public.sdr_ab_queue_before_insert() from public, anon, authenticated;
