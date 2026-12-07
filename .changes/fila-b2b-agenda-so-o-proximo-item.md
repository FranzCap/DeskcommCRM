---
impacto: nada_mudou
secao: corrigido
titulo: Fila B2B agenda só o próximo item pendente, em vez de carimbar o mesmo horário em todos
---

Depois de cada envio, a fila B2B programava o horário do próximo envio em TODOS os itens pendentes sem horário da organização — todos ficavam com o mesmo `next_send_at`. Na prática os envios continuavam espaçados pelo lote anti-ban e pelo teto diário, mas o agendamento por item estava destruído: se o lote falhasse, todos os itens estariam "vencidos" ao mesmo tempo e o tick mandaria um por minuto sem intervalo.

Agora só o próximo item da fila ganha o horário (o primeiro na ordem da reserva: maior prioridade, mais antigo). Os demais ficam sem horário até a vez deles — item sem horário já é elegível para envio, então nada trava e nenhuma fila para. O ritmo dos envios e o teto diário não mudam. Nada a fazer na atualização; os itens que já estão com o mesmo horário marcado seguem sendo enviados normalmente pelo lote.
