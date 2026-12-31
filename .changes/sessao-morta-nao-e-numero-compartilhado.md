---
impacto: capacidade_nova
secao: corrigido
titulo: Sessão morta antiga não trava mais a campanha como número compartilhado
---

A campanha SDR só fica pausada por número compartilhado quando a outra
conta tem sessão viva no mesmo número (WORKING, STARTING ou
SCAN_QR_CODE). Sessão antiga morta (FAILED/STOPPED) de outra conta não
conta mais como compartilhamento na porta que liga a campanha, na pausa
automática nem na reserva da fila — era isso que mantinha uma campanha
sem abordagem nova mesmo com o WhatsApp dela funcionando.
