---
impacto: capacidade_nova
secao: corrigido
titulo: Resposta a quem escreveu sai na hora, sem esperar o espaçamento anti-ban
---

Quem escrevia para o número ficava esperando a resposta por até 14 min 20 s — o espaçamento anti-ban entre envios (12 min + jitter) era cobrado também da resposta. Pior: com o timeout de visibilidade da fila em 10 min, o turno era dado como morto no meio da espera e a resposta já gerada era descartada sem enviar.

Agora a resposta em conversa que já existe sai na hora, sem esperar o espaçamento e sem limite de quantidade. O que continua exatamente como antes: o envio novo (abordagem fria, follow-up e campanha) mantém o espaçamento de 12–14 min entre mensagens; a janela horária de resposta continua valendo (fora dela, a resposta espera a abertura); e o `lastSentAt` continua avançando a cada resposta, então o próximo envio novo depois de uma resposta espera o gap cheio desde ela.
