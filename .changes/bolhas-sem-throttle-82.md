---
impacto: capacidade_nova
secao: corrigido
titulo: Bolhas da resposta saem com pausa humana, sem o throttle anti-ban
---

Quem respondia em conversa que já existe esperava 3–4 min ENTRE CADA bolha da resposta: o intervalo entre bolhas era o throttle anti-ban do número (3 min + jitter de até 2 min 20 s). Medido em produção: resposta de 3 bolhas em 7 min 05 s, turno de 418 s segurando o lock do número — e outro lead do mesmo número teve 5 turnos falhados com `lock_ocupado`.

Agora as bolhas de uma resposta saem com pausa humana de 1,2–3 s entre si (a base é a "Pausa entre as respostas" da versão do agente, travada nesse teto), e a resposta trava SÓ a conversa dela — nunca o número. O que continua exatamente como antes: o envio novo (abordagem fria, follow-up e campanha para contato sem histórico) mantém o espaçamento de 12–14 min entre mensagens e o lock do número; e o `lastSentAt` continua avançando a cada resposta, então o próximo envio novo depois de uma resposta espera o gap cheio desde ela.

Regra do dono (09/dez 14:24, refinada 10/dez 15:35): o throttle vale SÓ para a primeira mensagem. Depois que o cliente já está conversando, a resposta sai imediata, sem pausa, trava ou teto. Referente à issue #82.
