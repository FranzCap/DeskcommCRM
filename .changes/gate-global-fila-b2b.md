---
impacto: capacidade_nova
secao: corrigido
titulo: Fila de abordagem nunca mais estaciona sem motivo
---

A fila B2B ganha um gate global para todos os tenants: adiamento é sempre
finito (`infinity` proibido, teto de 7 dias), todo adiamento e toda falha
gravam o motivo no item, o WhatsApp do número é rechecado antes do envio
e o site publicado tem fonte única (o `site_url` do item da fila vence a
cópia do card). Item `site_gerado` sem site publicado não nasce; os já
estacionados sem motivo são curados pela migration 9537.
