---
impacto: nada_mudou
secao: corrigido
titulo: Fila B2B: os envios voltam — os ids da fila deixam de ser texto e viram uuid
---

A fila B2B parou em silêncio: desde o deploy de 04/dez/2026 nenhum envio saía, e o único sinal era um aviso no log. A causa estava no banco — quatro colunas da fila (`channel_session_id`, `conversation_id`, `contact_id` e `agent_id`) guardavam ids como texto, enquanto as tabelas com as quais a fila conversa guardam os mesmos ids como uuid. Na hora de reservar o próximo item e de varrer os follow-ups vencidos, o Postgres recusava a consulta e o tick morria antes de enviar qualquer coisa.

A correção converte as quatro colunas para uuid. Nada muda para quem opera: nenhum ajuste de tela, nenhuma ação no deploy — no próximo tick depois da atualização a fila volta a reservar, enviar e agendar follow-ups normalmente. Os envios que ficaram parados desde a pane não se perdem: os itens continuam pendentes e saem na ordem, dentro da janela e do teto diário da campanha.
