-- manifest: atualiza policies de rls com separacao select e write (agent+) e reaplica travas de suporte nas quatro tabelas da fila b2b

-- 1. Remove policies ALL antigas se existirem
DROP POLICY IF EXISTS tenant_isolation_prospecting_legal_bases_all ON public.prospecting_legal_bases;
DROP POLICY IF EXISTS tenant_isolation_prospecting_queue_items_all ON public.prospecting_queue_items;
DROP POLICY IF EXISTS tenant_isolation_prospecting_send_batches_all ON public.prospecting_send_batches;
DROP POLICY IF EXISTS tenant_isolation_prospecting_queue_events_all ON public.prospecting_queue_events;

DROP POLICY IF EXISTS tenant_isolation_prospecting_legal_bases_select ON public.prospecting_legal_bases;
DROP POLICY IF EXISTS tenant_isolation_prospecting_legal_bases_write ON public.prospecting_legal_bases;
DROP POLICY IF EXISTS tenant_isolation_prospecting_queue_items_select ON public.prospecting_queue_items;
DROP POLICY IF EXISTS tenant_isolation_prospecting_queue_items_write ON public.prospecting_queue_items;
DROP POLICY IF EXISTS tenant_isolation_prospecting_send_batches_select ON public.prospecting_send_batches;
DROP POLICY IF EXISTS tenant_isolation_prospecting_send_batches_write ON public.prospecting_send_batches;
DROP POLICY IF EXISTS tenant_isolation_prospecting_queue_events_select ON public.prospecting_queue_events;
DROP POLICY IF EXISTS tenant_isolation_prospecting_queue_events_write ON public.prospecting_queue_events;

-- 2. Cria policies granulares com RBAC (SELECT por fn_user_org_ids, WRITE por fn_role_at_least agent)
CREATE POLICY tenant_isolation_prospecting_legal_bases_select ON public.prospecting_legal_bases
  FOR SELECT USING (organization_id IN (SELECT fn_user_org_ids()));
CREATE POLICY tenant_isolation_prospecting_legal_bases_write ON public.prospecting_legal_bases
  FOR ALL USING (organization_id IN (SELECT fn_user_org_ids()) AND fn_role_at_least(organization_id, 'agent'))
  WITH CHECK (organization_id IN (SELECT fn_user_org_ids()) AND fn_role_at_least(organization_id, 'agent'));

CREATE POLICY tenant_isolation_prospecting_queue_items_select ON public.prospecting_queue_items
  FOR SELECT USING (organization_id IN (SELECT fn_user_org_ids()));
CREATE POLICY tenant_isolation_prospecting_queue_items_write ON public.prospecting_queue_items
  FOR ALL USING (organization_id IN (SELECT fn_user_org_ids()) AND fn_role_at_least(organization_id, 'agent'))
  WITH CHECK (organization_id IN (SELECT fn_user_org_ids()) AND fn_role_at_least(organization_id, 'agent'));

CREATE POLICY tenant_isolation_prospecting_send_batches_select ON public.prospecting_send_batches
  FOR SELECT USING (organization_id IN (SELECT fn_user_org_ids()));
CREATE POLICY tenant_isolation_prospecting_send_batches_write ON public.prospecting_send_batches
  FOR ALL USING (organization_id IN (SELECT fn_user_org_ids()) AND fn_role_at_least(organization_id, 'agent'))
  WITH CHECK (organization_id IN (SELECT fn_user_org_ids()) AND fn_role_at_least(organization_id, 'agent'));

CREATE POLICY tenant_isolation_prospecting_queue_events_select ON public.prospecting_queue_events
  FOR SELECT USING (organization_id IN (SELECT fn_user_org_ids()));
CREATE POLICY tenant_isolation_prospecting_queue_events_write ON public.prospecting_queue_events
  FOR ALL USING (organization_id IN (SELECT fn_user_org_ids()) AND fn_role_at_least(organization_id, 'agent'))
  WITH CHECK (organization_id IN (SELECT fn_user_org_ids()) AND fn_role_at_least(organization_id, 'agent'));

-- 3. Reaplica travas de suporte
DO $f$
BEGIN
  PERFORM public.fn_aplicar_travas_de_suporte();
END $f$;
