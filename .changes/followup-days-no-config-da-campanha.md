---
impacto: capacidade_nova
secao: corrigido
titulo: Sync do FraLib com followup_days não pausa mais a campanha
---

Antes, quando o FraLib sincronizava as configurações da fila e gravava `followup_days` no config da campanha, a validação recusava o config inteiro porque o campo não existia no schema — e a campanha pausava sozinha com "Falha inesperada no envio", sem enviar nada. Agora o campo existe no schema (opcional, de 1 a 30 dias, igual ao lado FraLib), o sync passa e a campanha segue enviando. Campanha gravada antes, sem o campo, continua funcionando igual.
