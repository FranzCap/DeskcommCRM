---
impacto: nada_mudou
secao: corrigido
titulo: E2E: parte 7 desdobrada numa nona parte; o relógio para de cortar PR sem culpa
---

O e2e cortava a parte 7 pelo relógio em toda PR: dois cortes em 24h, sem caso vermelho, e nas rodadas seguintes ela passava acima do orçamento. Redistribuir as specs entre as partes existentes não cabia mais, porque a suíte comum já estava na capacidade das sete partes.

`navegacao` e `prova-painel-provedores` passam a rodar na parte 9, nova, com os mesmos seeds das demais partes comuns. A parte 7 cai de ~1.140 s para ~570 s de suíte; a 9 nasce com ~570 s. Nada muda no produto nem no que é testado, só onde cada spec roda. Nada a fazer na atualização.
