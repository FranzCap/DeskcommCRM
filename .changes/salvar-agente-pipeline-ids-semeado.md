---
impacto: nada_mudou
secao: corrigido
titulo: Salvar o agente volta a funcionar quando o funil tem id semeado
---

O botão "Salvar rascunho" da tela do agente nunca habilitava quando o agente tinha o funil "Prospeccao SDR & Demonstracao" marcado. O funil tem um id semeado (`56490001-0000-0000-0000-000000000001`) que o banco aceita, mas a validação do formulário rejeitava como UUID inválido — e a tela não mostrava nenhuma mensagem de erro, então nada parecia errado. A validação agora aceita o formato que o Postgres aceita nesses ids, igual ao que já foi feito para a fila B2B. Quem tem agente com funil semeado volta a conseguir salvar; os demais agentes não mudam nada. Nada a fazer na atualização.
