---
impacto: nada_mudou
secao: corrigido
titulo: Aprendizado aprovado pelo tenant entra no prompt mesmo no modo nativo
---

Erro, acerto e regra aprovados no admin da FraLib agora entram no prompt do agente também quando o tenant está no modo nativo, que é o padrão de todos. Antes o bloco inteiro da configuração do tenant era descartado no nativo: o tenant aprovava, o simulador obedecia e o agente do WhatsApp ignorava em silêncio. O resto da personalização (nome, objetivo, personalidade, conhecimento, handoff, horário) continua só no modo personalizado, e a flag de ativação por tenant continua mandando.
