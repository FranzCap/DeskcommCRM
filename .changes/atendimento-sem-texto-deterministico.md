---
impacto: exige_acao
secao: corrigido
titulo: Nenhum agente manda texto pronto — follow-up, automação e abordagem são escritos pelo agente
---

Passo de follow-up de texto fixo, modelo pronto, modelo de reserva
automático e casamento de resposta por regra deixaram de enviar sem modelo:
o passo vira objetivo e quem escreve/classifica é o agente; sem
agente/modelo, espera ou falha com motivo, nunca sai texto pronto. Grafos
gravados são migrados (texto/modelo viram mensagem da IA, casamento vira
classificação da IA, ids e arestas preservados) e publicar passo antigo é
recusado com orientação de troca. Automação legada de WhatsApp também
delega ao agente publicado do número, com o texto antigo só como objetivo.
Disclosure não é mais prependado ao corpo do agente: o gate devolve para ele
se apresentar com as próprias palavras.

Ação do operador: revisar fluxos migrados — o objetivo herdado do texto
antigo pode precisar de ajuste fino na tela antes de republicar.
Rótulo de quem fala (`Nome:` ou nome em negrito sozinho na primeira linha)
também não abre mais mensagem de agente: o gate `prefixo_de_nome` veta e o
agente reescreve começando pelo texto.
