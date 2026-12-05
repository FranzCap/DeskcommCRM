---
impacto: capacidade_nova
secao: adicionado
titulo: Config do admin da FraLib chega por evento de webhook e só vale com a flag do tenant ligada
---

Quando o tenant salva na tela Agentes / CONTROLE DO SDR, a FraLib empurra a config para o webhook de entrada do CRM (o mesmo caminho do `site_ready`), com o evento `sdr_config_updated` e a assinatura HMAC da fonte. O CRM guarda a cópia por tenant e o agente passa a usá-la no próximo carregamento da config publicada: o nome fixo "Franz" do prompt base vira o `agent_name` do tenant e o bloco CONFIGURACAO DO TENANT é anexado ao system_prompt.

A novidade vem DESLIGADA: a cópia nova ganha a flag `ativo` em `false`, e a flag só é ligada por tenant, por ordem do dono (o primeiro é o 89). Atenção a quem já tinha cópia guardada pelo sync: com esta versão o bloco deixa de ser aplicado até a flag ser ligada — o comportamento volta a ser o nativo (Franz, sem bloco) até a ativação. Nada a fazer na atualização; a ativação é um comando no banco por tenant.
