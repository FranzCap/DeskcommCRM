---
impacto: capacidade_nova
secao: adicionado
titulo: Controles separados de domingo no sync FraLib: responder no domingo e prospecção no domingo
---

Antes, o admin da FraLib tinha um controle só de domingo: bloquear o domingo nos dias bloqueados desligava a prospecção E a resposta no domingo. Na prática, salvar no admin com o domingo bloqueado (o padrão, porque a fila não manda no domingo) escrevia `allow_sunday=false` no CRM e o agente ficava mudo no domingo — mesmo com o seletor "Responder mensagens recebidas" em "Sempre, 24/7".

Agora são dois controles separados no admin (tela Agentes / CONTROLE DO SDR): "Responder no domingo", LIGADO por padrão, e os dias bloqueados, que mandam só na prospecção. Com o padrão, o próximo save do admin escreve resposta no domingo LIGADA e prospecção de segunda a sábado — o agente continua respondendo no domingo e a fila continua sem mandar no domingo. Desmarcar "Responder no domingo" desliga só a resposta, sem tocar na prospecção; e tirar o domingo dos dias bloqueados liga só a prospecção, sem tocar na resposta.

Payloads antigos, sem o controle novo, continuam valendo como antes (a resposta no domingo deriva dos dias de prospecção quando o campo não vem). Nada muda para quem não usa o sync da FraLib.
