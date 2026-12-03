---
impacto: nada_mudou
secao: corrigido
titulo: O agente não fica mais em silêncio quando a resposta a uma mensagem se perde no caminho
---

Quando a resposta a uma mensagem do cliente falhava no envio e um retry marcava a mensagem como vista sem respondê-la, o agente concluía que outro turno já tinha respondido e ficava em silêncio — o cliente não recebia resposta nenhuma. A guarda anti-duplicata agora só conta um envio como resposta quando ele saiu depois da mensagem do cliente. Nada muda na operação: nenhum ajuste na VPS.
