---
impacto: nada_mudou
secao: corrigido
titulo: Fila B2B passa a ter só 2 origens: superadmin_pendente é removida
---

A Fila B2B tinha 3 origens e a terceira (`superadmin_pendente`) nunca teve nenhum lead: zero itens na fila e zero bases legais com essa origem. A fila passa a aceitar só `site_gerado` (prioridade 10) e `hunter_b2b` (prioridade 5) — na API de ingestão, `superadmin_pendente` agora é rejeitada na validação com 400, e os CHECKs do banco nas tabelas `prospecting_queue_items` e `prospecting_legal_bases` passam a listar só as 2 origens. Nenhum fluxo em produção usava a origem removida, então nada muda para quem opera. Crédito: @CodeAll.
