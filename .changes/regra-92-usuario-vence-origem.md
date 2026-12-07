---
impacto: capacidade_nova
secao: adicionado
titulo: No 92, quem é usuário da FraLib passa a ser atendido pelo suporte, não por vendas
---

Quando um usuário da FraLib escrevia no 92, o código decidia pelo texto da mensagem (classificação de intenção) — e, sem match, ele caía no agente de vendas. Um usuário com o site fora do ar recebia um pitch em vez de ajuda.

Agora o turno do 92 verifica a identidade antes da origem: se o telefone do contato está no espelho de usuários da FraLib (`fralib_usuarios_espelho`, migration 9528), quem atende é o agente de suporte que já existe — acima da campanha, da fila B2B e do roteador. Lead não está no espelho, então continua com vendas. A única coisa acima da checagem é a passagem explícita para outro agente (quem foi passado de propósito não volta sozinho), e o follow-up sem mensagem mantém o agente da conversa.

A novidade vem DESLIGADA: o espelho nasce vazio, e com ele vazio o comportamento é exatamente o de hoje — nada muda para ninguém até a ponte da FraLib começar a alimentá-lo (cadastro e troca de telefone) e o backfill preencher os usuários atuais. Nada a fazer na atualização; a ativação é a peça do lado da FraLib. O telefone é guardado na forma canônica (DDD + 9 dígitos): o móvel antigo sem o nono dígito casa com o WhatsApp novo, porque é a mesma linha — e o fixo não ganha o 9.
