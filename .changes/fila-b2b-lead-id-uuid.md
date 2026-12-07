---
impacto: nada_mudou
secao: corrigido
titulo: Varredura sem-whatsapp volta a listar — o lead_id da fila deixa de ser texto e vira uuid
---

A varredura de números sem WhatsApp (`pnpm ops:sem-whatsapp`) não listava ninguém: na hora de cruzar o item da fila com o lead do CRM, o banco recusava a consulta porque a fila guardava o id do lead como texto e o CRM guarda como uuid. É o mesmo defeito que parou a fila em dezembro, uma coluna depois.

A correção converte a coluna para uuid. Nada muda para quem opera: nenhum ajuste de tela, nenhuma ação no deploy — na próxima varredura depois da atualização os leads com mensagem falhada por número sem WhatsApp voltam a aparecer no relatório. Um único item sintético de teste (sonda canário, sem lead no CRM) é removido pela própria migração; nenhum lead real é tocado.
