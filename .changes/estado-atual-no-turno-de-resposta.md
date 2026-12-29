---
impacto: capacidade_nova
secao: corrigido
titulo: Agente responde com o estado atual da conta, não com o histórico velho
---

O turno de resposta passa a ler o estado atual gravado no contato
(`custom_fields.estado_atual`, com a data em `estado_atual_em`) e a injetá-lo
no contexto vencendo o histórico da conversa. Antes, só a mensagem
enfileirada pelo sistema carregava o estado real; quem escrevia para o
agente era respondido pelo histórico — por exemplo, ouvir "gere o primeiro
site" já tendo WhatsApp conectado, sites prontos e envio feito. Sem estado
gravado no contato, nada muda.
