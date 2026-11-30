-- manifest: reaplica travas de suporte nas quatro tabelas da fila b2b unificada

DO $
BEGIN
  PERFORM public.fn_aplicar_travas_de_suporte();
END $;
