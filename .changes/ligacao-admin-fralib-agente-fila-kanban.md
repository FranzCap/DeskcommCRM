---
impacto: capacidade_nova
secao: adicionado
titulo: Admin da FraLib passa a mandar no agente, na fila B2B e no kanban
---

O admin da FraLib (tela Agentes / CONTROLE DO SDR) passa a controlar o agente do tenant no CRM: nome, objetivo, personalidade, conhecimento, treino e gatilhos de handoff chegam por um sync autenticado (`POST /api/v1/tenants/[tenantId]/settings/sync`, token compartilhado) e viram um bloco "CONFIGURACAO DO TENANT" no prompt do agente — sem reescrever os prompts publicados. A fila B2B passa a ler janela, ritmo, teto diário, follow-up e liga/desliga do admin, e cada evento do agente no WhatsApp (follow-up, qualificação, negociação, fechamento, opt-out e handoff) move o card no kanban da FraLib. Sem sync, tudo continua como hoje; sem vínculo com o lead, a ponte não move nada. A fila nunca desliga sozinha: só o botão liga/desliga do admin pausa ou religa a campanha — fila vazia, erro ou falta de cópia não mudam o status. Para ligar, o deploy precisa do mesmo `FRALIB_SYNC_TOKEN` nas envs dos dois lados e de `FRALIB_BASE_URL` no CRM.
