---
impacto: capacidade_nova
secao: adicionado
titulo: Contato passado na conversa vira abordagem ao decisor
---

Quando alguém passa o contato do responsável dentro de uma conversa no WhatsApp, o agente agora consegue falar com essa pessoa sozinho, sem mandar mensagem direta.

O webhook salva o cartão: lê o vCard, cria ou reencontra o contato pelo telefone e registra quem passou, quando e em qual conversa (tabela nova `public.contatos_indicados`). No turno da conversa original, o agente chama a ferramenta nova `iniciar_abordagem_indicado`, que abre a conversa com o decisor e enfileira a primeira mensagem na fila B2B com a origem nova `contato_indicado` — o envio sai pelo número da campanha, na janela e no teto diário, com o texto escrito pelo agente na hora. A ferramenta recusa sozinha os casos que não devem virar abordagem: mesmo número de quem passou, número da empresa, número interno, contato já em abordagem e número sem WhatsApp.

Nada a fazer na atualização; a migration 9526 cria a tabela, a coluna `indicacao` no item da fila e abre a origem nova nos CHECKs. O trecho "QUANDO PASSAREM UM CONTATO" entra no roteiro do SDR pela interface do Deskcomm, sem código.
