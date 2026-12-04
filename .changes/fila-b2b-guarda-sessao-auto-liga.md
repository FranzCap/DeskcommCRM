---
impacto: capacidade_nova
secao: corrigido
titulo: "Fila B2B: campanha desliga sem WhatsApp e liga sozinha quando ele volta"
---

A campanha da fila B2B passa a seguir o WhatsApp dela (decisão do usuário,
03/dez/2026): sem número conectado ela fica desligada; conectou, volta a
`running` sozinha — assim nenhum lead é queimado. A pausa automática é só por
falta de WhatsApp; a pausa do tenant no botão do admin é separada e nunca é
desfeita pelo tick.

O que muda no envio: a fila só reserva item com a campanha `running` e a
sessão `WORKING`; mensagem que fica `queued` no canal volta a `pending` em
vez de marcar `sent` sem nada sair; e a campanha que pausa entre a reserva e
o envio devolve o item a `pending` em vez de marcá-lo `failed`.

Schema: coluna `pausada_por_falta_de_whatsapp` em `prospecting_campaigns`
(migration 9520) — a marca que separa a pausa automática da manual.
