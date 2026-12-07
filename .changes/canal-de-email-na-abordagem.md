---
impacto: capacidade_nova
secao: adicionado
titulo: A abordagem da fila B2B sai também por e-mail, e o agente pode enviar e-mail sozinho
---

A abordagem da fila B2B saía só pelo WhatsApp. Agora, no mesmo item e com o mesmo texto escrito pelo agente, o lead que tem e-mail cadastrado no card recebe a abordagem também por e-mail — ao mesmo tempo que o WhatsApp. Lead sem e-mail não muda nada: só WhatsApp, como antes. O e-mail nunca substitui o WhatsApp e não pede permissão prévia: ele é adicionado junto.

O envio sai pelo transporte que a instalação já tem (SMTP configurado, senão a Resend da plataforma; conta Resend da organização quando conectada). O aceite do servidor fica registrado por envio, e o bounce volta pelo webhook de entrega — "lido" não conta como prova e não é registrado. O agente também ganhou a ferramenta `enviar_email`: quando alguém pedir contato por e-mail, ele envia sozinho para o endereço do card, sem inventar destinatário.

Nada a fazer na atualização: sem e-mail configurado na instalação, a fila segue só com WhatsApp. Quem quiser o retorno do bounce configura o segredo do webhook da Resend (`RESEND_WEBHOOK_SECRET`, no painel da conta, em Webhooks) — sem ele, o envio funciona e o bounce só não é registrado.
