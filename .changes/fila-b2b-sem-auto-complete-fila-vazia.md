---
impacto: nada_mudou
secao: corrigido
titulo: A campanha da fila B2B não se desliga mais sozinha quando a fila esvazia
---

Quando a fila ficava sem candidato e sem item pendente, o tick marcava a campanha como terminada — inclusive a campanha da fila B2B, que vive de sites prontos que ainda vão chegar. Nenhum caminho a reativava depois, e o próximo site pronto falhava ao enviar. Agora a campanha da fila fica em andamento e ociosa, esperando o próximo site; só o tenant desliga, pausando no admin. A campanha comum continua terminando como antes quando a lista acaba. Nada a fazer na atualização.
