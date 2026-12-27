---
impacto: capacidade_nova
secao: corrigido
titulo: SDR cita fato real primeiro e teste A/B de decisão sem risco
---

A abertura do SDR de venda de sites passa a citar os dados reais do card
(nome, serviço/categoria, cidade, nota e avaliações) antes de falar de
site ou concorrente, nos dois scripts. Concorrente só é citado com prova
conferida no card, e o link só sai depois de autorização do responsável —
objeção, recusa, robô e atendente não recebem link empurrado.

Junto entra o teste A/B autorizado: metade dos contatos novos de cada
campanha segue o script por etapas de hoje (A) e metade recebe o script
de decisão sem risco (B: site pronto para julgar, ver sem custo, custo só
se publicar), com alocação estável por contato, mesmo teto diário da
campanha e métricas por braço (decisor, fato citado, autorização de link,
feedback, preço, fechamento e opt-out) na view `sdr_ab_relatorio`.
Desligar é `experimento_sdr.ativo=false` na config da campanha, sem
deploy. Quem opera não precisa configurar nada.
