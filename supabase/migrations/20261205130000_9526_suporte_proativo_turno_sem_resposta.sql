-- manifest: outbox do suporte proativo aceita o kind turno_sem_resposta — o aviso do turno que ficou mudo duas vezes (caso Splash/Bella) enfileira na mesma outbox que o erro de geração; sem alargar o CHECK, o insert morre e o dono nunca é avisado
-- =============================================================================
-- Migration 9526: kind turno_sem_resposta na outbox do suporte proativo
-- =============================================================================
--
-- O CHECK de `kind` da 9522 só aceitava 'site_generation_failed'. O aviso de
-- turno sem resposta (o turno do agente ficou mudo duas vezes seguidas — o
-- caso Splash/Bella, 05/dez/2026) enfileira na MESMA outbox, com kind
-- 'turno_sem_resposta'; sem alargar o CHECK, o insert morre em `check
-- constraint violation` e o dono nunca é avisado. O CHECK novo é o mesmo
-- vocabulário, com o segundo kind — nada muda para as linhas existentes
-- (todas 'site_generation_failed').
--
-- Idempotente: o bloco troca o CHECK só quando a definição ainda é a velha
-- (sem 'turno_sem_resposta'); reaplicar com o CHECK novo já no lugar não
-- toca em nada. O nome da constraint é procurado pela definição, não fixado
-- — o CHECK da 9522 nasceu inline, sem nome, e o nome automático pode variar
-- por instalação. O `drop constraint if exists` literal na frente cobre o
-- caso do nome canônico (`suporte_proativo_outbox_kind_check`, o nome
-- automático de `kind` nesta tabela) e é a proteção que o teste
-- `reconstruir-constraint-derruba-antes` exige no mesmo arquivo; o bloco
-- dinâmico cobre o nome que não for o canônico. Se o CHECK novo já estiver
-- no lugar, o drop literal o derruba e o bloco o recria idêntico — dentro da
-- transação da migration, sem janela visível.

alter table public.suporte_proativo_outbox drop constraint if exists suporte_proativo_outbox_kind_check;

do $$
declare
  nome_da_constraint text;
  definicao text;
begin
  select conname, pg_get_constraintdef(oid) into nome_da_constraint, definicao
    from pg_constraint
   where conrelid = 'public.suporte_proativo_outbox'::regclass and contype = 'c'
     and pg_get_constraintdef(oid) like '%kind%' limit 1;
  if definicao is not null and definicao not like '%turno_sem_resposta%' then
    execute 'alter table public.suporte_proativo_outbox drop constraint ' || quote_ident(nome_da_constraint);
    definicao := null;
  end if;
  if definicao is null then
    alter table public.suporte_proativo_outbox
      add constraint suporte_proativo_outbox_kind_check
      check (kind in ('site_generation_failed', 'turno_sem_resposta'));
  end if;
end $$;
