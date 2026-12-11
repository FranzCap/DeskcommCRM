---
impacto: capacidade_nova
secao: adicionado
titulo: Turno de resposta recebe os dados do lead (negócio, site e cidade)
---

Nas respostas a mensagens que chegam, o agente agora recebe os dados do lead: o card do negócio (concorrente e avaliação, quando o funil marca que a IA pode ler), o link do site pronto e a cidade do contato. Antes ele só recebia o nome, o telefone e o histórico, e por isso omitia o dado ou inventava — agora personaliza a resposta com o dado real.

O site só é citado quando o roteiro libera (o roteiro SDR só libera o link após o micro-sim). Se não houver dado, o turno segue exatamente como antes.

Nada a fazer na atualização; a migration 9528 declara os campos concorrente e avaliação nos funis de prospecção SDR de todos os tenants. O preenchimento desses campos no card continua sendo feito pela equipe ou pela pesquisa do Hunter/Radar — esta mudança só entrega ao agente o que já está no card.
