---
impacto: capacidade_nova
secao: corrigido
titulo: Fila B2B envia com o agente do próprio tenant, não com o do tenant 2
---

A fila de prospecção resolvia o agente que escreve a abordagem por um mapa
fixo no código, que só conhecia os agentes do tenant 2. Para qualquer outro
tenant, o envio falhava antes de escrever a mensagem — o item voltava para
a fila a cada 15 minutos, para sempre, sem erro gravado. O tenant 82, por
exemplo, tinha 34 itens parados e 0 enviados, mesmo com o agente próprio
publicado e a campanha apontando para ele.

Agora o agente sai da campanha do item (`config.agent_id`): cada tenant
envia com o seu próprio SDR. Quando a org não tem agente publicado, o item
falha de forma visível (status `failed`, com o motivo registrado), em vez de
girar na fila em silêncio — e pode ser reenfileirado depois que o agente
for publicado. O tenant 2 não muda nada: a campanha dele já apontava para o
mesmo agente do mapa, e a origem hunter continua com o agente B2B de sempre.
Os itens antigos parados retomam sozinhos no próximo ciclo, sem conserto
de dados.
