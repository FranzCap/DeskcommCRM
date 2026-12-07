---
impacto: capacidade_nova
secao: adicionado
titulo: Fila B2B ganha escada de limites de envio por número
---

Cada número conectado agora sobe de volume por degraus — 5, 13, 25 e 50 abordagens por dia — e só sobe quando prova saúde: sessão estável, falha de entrega abaixo de 5%, no máximo 1 STOP por dia, resposta sem despencar e teto realmente usado. Se a falha passar de 20% num dia, houver 2 ou mais STOPs ou a sessão for restrita, o número desce sozinho na hora (com trava de 7 dias para subir de novo; a segunda descida em 30 dias volta ao começo, com trava de 30 dias). O follow-up conta no teto, como a abordagem. Nada muda para quem já envia: o tenant 2 mantém 30 por dia e os tenants 77 e 82 mantêm 10; os números novos começam em 5 por dia. Nada a fazer na atualização — a escada vale sozinha a partir do deploy, e cada subida e descida fica registrada para consulta.
