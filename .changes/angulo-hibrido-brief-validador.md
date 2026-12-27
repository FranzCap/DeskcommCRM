---
impacto: capacidade_nova
secao: corrigido
titulo: Abordagem SDR com dado real, nome do tenant e validador por estado
---

A abertura e o follow-up da fila passam a receber o mesmo dado real do lead que o turno de resposta já recebia (nota, avaliações, segmento, cidade e link do site), sem depender de campo liberado no funil — era o defeito que fazia a abordagem sair genérica mesmo com o card completo. O nome do agente configurado pelo tenant entra no brief da abertura e do turno (nunca nome fixo; apresentação só com o nome, sem marca depois), concorrente só entra quando conferido de verdade e o estado da conversa (dono entrou, recado ao robô, já tem site, preço, recusa, follow-ups) fica gravado por lead. Antes de enviar, um validador por estado confere bolha curta, link só depois da dor e só o daquele lead, site só com link, sem promessa de topo, fato igual ao brief, nome certo, recusa com parada única, robô com um recado só e preço na escala: falhou, o agente reescreve uma vez com o motivo; falhou de novo, aquela mensagem não sai e o motivo fica registrado. Quem opera não precisa configurar nada.
