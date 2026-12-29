---
impacto: nada_mudou
secao: corrigido
titulo: Print da própria instalação resolve pelo DNS público
---

O domínio da própria instalação resolve, de dentro da rede, para o proxy interno que só escuta HTTP; o download HTTPS do print do site gerado não conectava. Agora esse host é resolvido pelo DNS público e o IP público é validado e pinado como qualquer outro, com SNI/Host do domínio e as mesmas conferências de redirect, tipo, bytes e tamanho.
