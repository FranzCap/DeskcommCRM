---
impacto: capacidade_nova
secao: corrigido
titulo: Trava de número novo (go-live) libera sozinha o número que já opera, para todos os tenants
---

Até agora, se a linha de saúde de um número nascia depois de ele já ter enviado — a sessão caiu e voltou, ou o tick criou a linha na observação do FAILED — o tick tratava o número como recém-nascido: travava o outbound com motivo go_live, abria o item "Número novo aguardando liberação" na Central e esperava um humano resolver, para sempre. Não havia saída automática para esse caso.

Agora o tick confere a saída real do número (mensagem enviada, entregue ou lida — a mesma régua da migration 0793) antes de travar: número que já opera libera sozinho no próximo tick, com o item da Central fechado junto. Número genuinamente novo, sem nenhuma saída, continua travado até a liberação humana, exatamente como antes.

O que muda para quem opera: nada a configurar e nada a fazer no deploy — a liberação acontece sozinha no tick de saúde (a cada 5 minutos).
