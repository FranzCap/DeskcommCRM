---
impacto: nada_mudou
secao: corrigido
titulo: Envio fixo para número sem WhatsApp para na primeira tentativa, sem queimar retry
---

Quando o canal recusa o destino em definitivo (número sem WhatsApp, malformado ou sem telefone), o passo de texto fixo do fluxo encerra na primeira tentativa com o motivo registrado na inscrição, em vez de re-tentar até esgotar o job. Falha transitória (sessão caída, timeout) continua re-tentando espaçado. Nada a fazer na atualização.
