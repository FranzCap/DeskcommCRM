---
impacto: exige_acao
secao: corrigido
titulo: App e worker passam a subir ligados à rede do FraLib (o LLM não cai mais a cada deploy)
---

Todo deploy que recriava os containers derrubava a rota do app e do worker para o `omniroute` (o gateway do LLM da FraLib), porque a ligação era feita à mão e não estava escrita em arquivo nenhum. Aconteceu em 11 deploys seguidos — depois de cada um, alguém tinha que religar a rede à mão para o agente voltar a responder.

Agora a ligação está declarada num arquivo novo, `docker-compose.fralib-rede.yml`, que liga só app e worker à rede externa `fralib_default`, além da rede interna. O comando de deploy ganha uma opção a mais (`-f docker-compose.fralib-rede.yml`) e a recriação mantém a ligação sozinha. O `docker-compose.prod.yml` não foi tocado, nenhum serviço além de app e worker muda, nenhuma porta é publicada, nenhuma variável nova no `.env`, nenhuma migration.

## Requer atenção

O comando de deploy passa a levar o arquivo novo:

`docker compose -f docker-compose.prod.yml -f docker-compose.fralib-rede.yml --env-file .env up -d --no-deps --force-recreate app worker scheduler`

Antes de recriar, o pré-voo confere que a rede `fralib_default` existe (`docker network inspect fralib_default`) e que o `docker compose config` renderizado mostra app e worker nas duas redes. Se a rede não existir, o deploy para antes de tocar em qualquer coisa — nunca crie uma rede vazia com esse nome. Quem rodar o `up -d` sem a opção nova recria os containers sem a ligação e o problema volta.
