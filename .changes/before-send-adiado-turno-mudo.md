---
impacto: nada_mudou
secao: corrigido
titulo: O envio não trava mais o número quando o espaçamento anti-ban pede espera
---

Quando o número precisava esperar o espaçamento anti-ban antes de enviar, a espera acontecia dentro da transação, com a trava do número na mão: todo outro envio do mesmo número enfileirava atrás dela, a espera passava de 60 segundos e o turno morria sem deixar rastro — o cliente ficava sem resposta e ninguém via o caso. Agora a espera acontece antes da transação, a trava tem orçamento de 15 segundos, e o envio que não cabe na hora é adiado para a próxima tentativa em vez de morrer. Quando o agente fica mudo sem razão (o cliente escreveu e nada saiu), o turno é marcado como falha, tenta de novo uma vez e, se falhar de novo, o dono é avisado no WhatsApp.
