---
impacto: nada_mudou
secao: corrigido
titulo: Print hospedado na própria instalação chega como imagem
---

O print do site gerado mora no domínio da própria instalação, que de dentro da rede resolve para endereço interno; o download da imagem era recusado como destino interno e só a legenda chegava. Agora o host de `NEXT_PUBLIC_APP_URL` pode resolver interno, mantendo resolução única, conexão ao IP resolvido, sem redirect e com conferência de tipo, bytes e tamanho. Qualquer outro host interno continua recusado.
