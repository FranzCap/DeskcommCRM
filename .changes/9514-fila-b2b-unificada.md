---
impacto: capacidade_nova
secao: adicionado
titulo: Fila B2B unificada com cadência anti-ban e consumo no tick de prospecção
---

A prospecção ganha a Fila B2B unificada com ingestão autenticada (via cron interno ou Bearer dsk_), controle rigoroso de janela de envio (08:00 às 19:00 no fuso America/Sao_Paulo) e cadência de lotes com intervalos de 180 a 240 segundos e pausas de 600 a 900 segundos persistidos em banco (`prospecting_send_batches`).

O consumo é executado periodicamente pelo tick de prospecção (`/api/v1/cron/prospecting`), que processa o próximo item elegível respeitando as fronteiras de isolamento multitenant, registra o `external_id` no envio aceito, emite eventos canônicos de auditoria (`api_audit_log` e `prospecting_queue_events`) e recupera automaticamente itens presos em reserva por mais de 10 minutos. O operador da VPS não precisa alterar `.env` nem rodar comandos manuais: a migration 9514 é aplicada pelo fluxo canônico de release e o baseline foi atualizado com RLS completo.
