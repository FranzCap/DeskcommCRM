---
impacto: capacidade_nova
secao: corrigido
titulo: Fila B2B blindada por tenant: evento de outro tenant não vira lead na org errada
---

O webhook de captação nunca olhava o `tenant_id` do evento — confiava só na fonte. Um lote de `site_ready` carimbado com o tenant errado caía inteiro na mesma organização e a fila mandava mensagem para leads de outros tenants. Agora a fonte com fila só aceita o tenant dela: evento divergente (ou sem tenant) é recusado na porta com 409 `tenant_divergente`, sem criar lead, e aparece na tela "Leads recebidos" com o motivo. Como segunda rede, a validação do envio falha o item com `tenant_divergente` quando o tenant dele diverge do tenant da campanha — sem enviar e sem pausar a campanha. O enqueue também dedupa por (organização, lead, campanha) enquanto houver item ativo, então um reenvio com outro formato de chave não duplica o lead na fila. Crédito: @CodeAll.
