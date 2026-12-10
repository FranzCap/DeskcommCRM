---
impacto: capacidade_nova
secao: adicionado
titulo: O turno do agente passa a respeitar a origem do lead (hunter vai para o B2B, site vai para o SDR)
---

O roteador decidia quem atende cada mensagem só pela intenção do texto — e um lead hunter perguntando preço podia classificar como SaaS e trocar de agente no meio da conversa, ou um lead de site cair no SDR pelo desempate do agente publicado da sessão. A conversa que nasceu de uma abordagem da fila já tinha seu degrau (a fila sabe quem abordou), mas o lead que escreveu primeiro — antes da abordagem sair, com o item cancelado, ou sem item de fila — não tinha nada que o prendesse ao agente certo.

Agora a resolução do agente tem um degrau de origem, logo abaixo do degrau da fila e acima do classificador: o lead hunter (origem `hunter_b2b`) é atendido pelo agente B2B da própria organização, e o lead de site gerado (origem `site_gerado` ou etiqueta `lead_site_fralib`) pelo SDR da própria organização. O agente sai de fonte por org, nunca de id fixo: o SDR é o da campanha do item (`config.agent_id`, a mesma fonte que a fila usa), e o B2B é o membro do roteador cuja intenção é a da origem. Sem membro, sem agente na campanha ou sem origem conhecida, o turno segue exatamente como antes — o degrau falha aberto e nunca sequestra a conversa para o agente errado. O tenant 2 não muda nada: a campanha dele já aponta para o mesmo SDR e o membro B2B do roteador dele já é o de sempre.

Limitação conhecida: o produto não tem campo de papel no agente, e o nome da intenção do membro é texto livre — o degrau casa o membro pela palavra da origem no nome ou na descrição da intenção (o texto do roteador-modelo, clonado para cada tenant novo). Se a organização renomear o membro, o degrau deixa de enxergá-lo e o turno volta a classificar; o conserto durável (campo de papel ou regra de origem declarada no roteador) fica para um item futuro.
