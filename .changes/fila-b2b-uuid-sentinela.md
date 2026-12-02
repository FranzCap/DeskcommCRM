---
impacto: capacidade_nova
secao: corrigido
titulo: Fila B2B volta a drenar: campanha com IDs do seed não pausa mais sozinha
---

A campanha da Fila B2B pausava sozinha no primeiro ciclo depois de ligada e nenhum lead recebia a mensagem do site: o validador do config rejeitava os IDs gravados pelo seed (`agent_id 22222222-...` e `pipeline_id 56490001-0000-...`) porque o Zod 4 exige UUID no formato rígido, enquanto o banco aceita qualquer hexadecimal 8-4-4-4-12. O validador passa a aceitar o formato do banco nesses dois campos, e a campanha sem candidato clássico não é mais marcada como terminada enquanto houver item pendente na fila — ela segue ligada e os itens saem um por ciclo, no ritmo anti-ban. Crédito: @CodeAll.
