-- manifest: contato passado na conversa vira abordagem ao decisor (contato_indicado): origem nova nos CHECKs da fila, coluna indicacao no item e tabela contatos_indicados com RLS por organization_id, leitura por organização e escrita a partir de agent, gatilho LGPD na anonimização e travas do suporte.
-- =============================================================================
-- Migration 9527: contato passado vira abordagem ao decisor (contato_indicado)
-- =============================================================================
--
-- (1) Origem nova 'contato_indicado' nos CHECKs de origin das duas tabelas da
-- fila. Os nomes são os da 9517 (que recriou os CHECKs sem nome da 9514 com
-- nome explícito). A lista atual é ('site_gerado', 'hunter_b2b') — a 9517
-- removeu 'superadmin_pendente' em 02/dez, então ele NÃO volta aqui.
-- (2) O CHECK de tenant fora do 2: só 'site_gerado' valia; o indicado vale
-- para qualquer tenant, então entra 'contato_indicado' na lista.
-- (3) Coluna indicacao jsonb no item — o contexto da indicação, lido pelo
-- tick na hora de gerar a abordagem.
-- (4) Tabela public.contatos_indicados — a trilha de auditoria da indicação
-- (quem passou, quando, em qual conversa), com RLS por organization_id no
-- padrão das tabelas da fila (9514). Unicidade por mensagem de origem: a
-- reentrega do mesmo evento de webhook não cria segunda linha. Leitura por
-- organização, escrita a partir de `agent` (o molde da 9515 para as tabelas
-- da fila) — policy `ALL` só-tenancy deixaria o `viewer` reescrever a
-- trilha falando direto com o PostgREST.
-- (5) LGPD: a virada de `is_anonymized` redige o dado pessoal do indicado
-- (gatilho, desenho da 0391/9419).
-- (6) As três travas do suporte, DEPOIS da tabela e dos grants.

ALTER TABLE public.prospecting_legal_bases
  DROP CONSTRAINT IF EXISTS prospecting_legal_bases_origin_check;
ALTER TABLE public.prospecting_legal_bases
  ADD CONSTRAINT prospecting_legal_bases_origin_check
    CHECK (origin IN ('site_gerado', 'hunter_b2b', 'contato_indicado'));

ALTER TABLE public.prospecting_queue_items
  DROP CONSTRAINT IF EXISTS prospecting_queue_items_origin_check;
ALTER TABLE public.prospecting_queue_items
  ADD CONSTRAINT prospecting_queue_items_origin_check
    CHECK (origin IN ('site_gerado', 'hunter_b2b', 'contato_indicado'));

ALTER TABLE public.prospecting_queue_items
  DROP CONSTRAINT IF EXISTS prospecting_queue_items_non_t2_only_site;
ALTER TABLE public.prospecting_queue_items
  ADD CONSTRAINT prospecting_queue_items_non_t2_only_site
    CHECK (tenant_id = 2 OR origin IN ('site_gerado', 'contato_indicado'));

ALTER TABLE public.prospecting_queue_items
  ADD COLUMN IF NOT EXISTS indicacao jsonb NULL;

CREATE TABLE IF NOT EXISTS public.contatos_indicados (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  contato_id uuid NOT NULL REFERENCES public.contacts(id),
  indicado_por_contato_id uuid NOT NULL REFERENCES public.contacts(id),
  conversa_origem_id uuid NOT NULL REFERENCES public.conversations(id),
  mensagem_origem_id uuid NOT NULL REFERENCES public.messages(id),
  telefone_passado text NOT NULL,
  nome_passado text NULL,
  status text NOT NULL DEFAULT 'pendente'
    CHECK (status IN ('pendente', 'em_andamento', 'concluido', 'recusado')),
  motivo_recusa text NULL,
  queue_item_id uuid NULL REFERENCES public.prospecting_queue_items(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  acted_at timestamptz NULL,
  CONSTRAINT contatos_indicados_org_mensagem_key UNIQUE (organization_id, mensagem_origem_id)
);

ALTER TABLE public.contatos_indicados ENABLE ROW LEVEL SECURITY;

-- Leitura por organização; escrita a partir de `agent` (9515). O `DROP` da
-- policy `ALL` antiga vem primeiro porque esta migration já circulou com ela
-- (a policy `ALL` só-tenancy não pode sobreviver ao lado da escrita com
-- papel: as duas se somariam por OR e o `viewer` continuaria escrevendo).
DROP POLICY IF EXISTS tenant_isolation_contatos_indicados_all ON public.contatos_indicados;
DROP POLICY IF EXISTS tenant_isolation_contatos_indicados_select ON public.contatos_indicados;
DROP POLICY IF EXISTS tenant_isolation_contatos_indicados_write ON public.contatos_indicados;
CREATE POLICY tenant_isolation_contatos_indicados_select ON public.contatos_indicados
  FOR SELECT USING (organization_id IN (SELECT fn_user_org_ids()));
CREATE POLICY tenant_isolation_contatos_indicados_write ON public.contatos_indicados
  FOR ALL USING (organization_id IN (SELECT fn_user_org_ids()) AND fn_role_at_least(organization_id, 'agent'))
  WITH CHECK (organization_id IN (SELECT fn_user_org_ids()) AND fn_role_at_least(organization_id, 'agent'));

REVOKE ALL ON public.contatos_indicados FROM anon, public;
GRANT SELECT, INSERT, UPDATE ON public.contatos_indicados TO authenticated, service_role;

-- (5) LGPD: anonimizar o contato indicado redige o que foi passado dele.
-- telefone_passado e nome_passado SÃO o dado pessoal do indicado (o telefone
-- e o nome que vieram no cartão compartilhado); motivo_recusa é texto livre
-- que pode nomeá-lo. A porta é a virada de `is_anonymized` em `contacts` — o
-- mesmo desenho da 0391 (9419) — por onde passam os DOIS caminhos de
-- anonimização, então não há caminho que escape por construção. A LINHA fica
-- (é a trilha de auditoria da indicação); só o dado pessoal some. O vínculo
-- com quem passou (indicado_por_contato_id) fica: é só identificador, e o
-- contato de quem passou já é anonimizado na própria `contacts`.
create or replace function public.fn_contatos_indicados_do_contato_anonimizado()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.is_anonymized and not coalesce(old.is_anonymized, false) then
    update public.contatos_indicados
       set telefone_passado = '[redigido]',
           nome_passado = null,
           motivo_recusa = null
     where organization_id = new.organization_id
       and contato_id = new.id;
  end if;
  return null;
end;
$$;

revoke all on function public.fn_contatos_indicados_do_contato_anonimizado() from public;
revoke execute on function public.fn_contatos_indicados_do_contato_anonimizado() from anon, authenticated;

drop trigger if exists trg_contatos_indicados_do_contato_anonimizado on public.contacts;
create trigger trg_contatos_indicados_do_contato_anonimizado
  after update of is_anonymized on public.contacts
  for each row execute function public.fn_contatos_indicados_do_contato_anonimizado();

-- (6) As três travas do suporte, DEPOIS da tabela e dos grants. A varredura
-- de `fn_aplicar_travas_de_suporte()` percorre `pg_class` no momento em que
-- roda; sem esta linha a tabela fica sem `support_write_insert/update/delete`
-- na instalação por migrations (e o baseline as planta no seu apêndice).
DO $f$
BEGIN
  PERFORM public.fn_aplicar_travas_de_suporte();
END $f$;
