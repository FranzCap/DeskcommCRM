---
impacto: capacidade_nova
secao: corrigido
titulo: Fila B2B recusa número sem WhatsApp na ingestão e avisa a FraLib quando o envio falha por isso
---

Antes, um lead com telefone fixo sem WhatsApp entrava na fila, o envio falhava e o item ficava marcado como enviado (caso H2O Piscinas). Agora a ingestão pergunta ao WhatsApp antes de enfileirar e recusa o item sem criar base legal nem item; quando o envio falha porque o número não tem WhatsApp, o tick avisa a FraLib para mover o card para `sem_whatsapp`. A checagem falha aberta quando o WhatsApp não responde — o item segue como antes. O stage `sem_whatsapp` só é aceito pela FraLib depois da PR do vocabulário no fralib-core; até lá, a ponte registra e segue.
