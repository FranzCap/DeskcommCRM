---
impacto: nada_mudou
secao: corrigido
titulo: Criar negócio volta a funcionar nos funis semeados
---

Antes, criar um negócio nos funis semeados — entre eles "Prospecção SDR & Demonstração" — falhava com "Invalid UUID" antes de qualquer chamada de rede: o id desses funis é um UUID versão 0, que o Postgres aceita mas a validação recusava. Agora a criação (e a clonagem para esses funis) aceita o id e o negócio é criado normalmente. Nada a fazer na atualização.
