---
impacto: capacidade_nova
secao: corrigido
titulo: Fila B2B: a abordagem passa a ser escrita pelo agente na hora do envio
---

A fila não manda mais texto fixo: na hora do envio, o agente da origem escreve a mensagem com os dados da empresa — SDR para site gerado, B2B para hunter — e o link do site só sai conforme o roteiro (após autorização do cliente). A resposta volta para o mesmo agente que abordou.

O que muda para quem opera: follow-up automático 2 dias depois do envio, se não responder, dentro da janela de envio; a pausa de 10–15 min entre lotes passa a valer de verdade; a fila passa a respeitar o `daily_limit` da campanha (hoje 10/dia na 46facf0b — para subir o volume, muda-se o `daily_limit` na campanha); falha de envio no WhatsApp não é mais marcada como enviada; e o handoff por palavra solta (o "para" da saudação automática) não acontece mais. No deploy, os itens hunter com o agente errado (SDR) são corrigidos para o B2B.
