---
impacto: nada_mudou
secao: corrigido
titulo: Item sem conversa ou sem canal não trava mais a fila de prospecção
---

Na fila B2B da prospecção, um item que ainda não tinha conversa ou canal do WhatsApp era reservado, devolvido para a fila e reservado de novo na rodada seguinte. Ele nunca era enviado, e cada volta consumia a cadência anti-ban que os envios de verdade precisavam: a fila andava para trás.

Agora esse item sai da fila na primeira rodada, com o motivo escrito em `last_error` (`sem_conversa`, `sem_canal` ou `sem_conversa_e_sem_canal`), e não mexe no lote nem no horário dos outros itens. Nada muda para quem já opera: não há migration, não há configuração nova e nenhum item é apagado.
