---
impacto: capacidade_nova
secao: corrigido
titulo: Frase-código do anúncio roteia para o agente da campanha também com o canal aberto
---

Antes, a campanha de entrada (a frase que o lead do anúncio manda no WhatsApp) só era avaliada em canal com gate de allowlist. Em canal aberto, a frase não marcava a conversa com o agente declarado na campanha, e quem atendia era decidido pelo classificador de intenção do roteador — que erra e joga o lead no agente errado. Agora a frase-código marca a conversa com o agente da campanha em qualquer gate, antes do classificador; a autorização do contato para a IA continua sendo só do allowlist. Nada a fazer na atualização: quem já registrou campanhas em `campanhas_whatsapp` passa a ter a rota valendo também no canal aberto.
