---
impacto: capacidade_nova
secao: corrigido
titulo: Lead FraLib nasce com identidade completa na fila
---

Card e item de fila de lead FraLib passam a nascer com as duas marcas de
identidade (`external_id = fralib_lead_<lead_id>` e `fralib_lead_id`),
derivadas uma da outra no webhook e no enfileiramento. Marcas divergentes
são recusadas na porta. Sem isso o item estacionava como
`sem_identidade_lead` e nunca era abordado.
