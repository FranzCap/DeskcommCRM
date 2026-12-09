---
impacto: capacidade_nova
secao: corrigido
titulo: Resposta em conversa que já existe não tem mais teto de 20 por hora
---

O gate que contava quantas respostas automáticas uma conversa já tinha recebido numa janela de 60 minutos (20 por padrão) foi removido da cadeia de envio. Uma conversa pode agora receber quantas respostas forem necessárias, sem veto e sem pausa automática — a decisão é que resposta não tem teto nenhum: nem por conversa, nem por dia, nem por volume.

O que continua exatamente como antes: o teto diário de envio (warm-up e limite diário) continua valendo só para o envio novo da fila (abordagem, follow-up e campanha); a janela horária de resposta continua valendo; e os outros gates (stop, LGPD, pacing, spinning, promessa) continuam barrando o que barravam. O override por organização em `anti_ban.teto_de_respostas` continua gravado no banco, mas o turno de resposta não o lê mais.

Atenção: sem o teto, dois atendimentos automáticos conversando sozinhos não têm mais a trava de contagem — foi a decisão do dono, que já pesou o incidente de 216 respostas em uma hora.
