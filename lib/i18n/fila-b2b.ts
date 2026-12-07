/**
 * Textos da tela da Fila B2B (`app/app/prospecting/fila/_client.tsx`). Num
 * arquivo próprio para não disputar linha com outras mudanças da prospecção
 * no dicionário — o mesmo padrão do "Arquivo da primeira abordagem".
 *
 * Os RÓTULOS dos estados (`ROTULOS_DOS_STATUS_DA_FILA`, em
 * `lib/prospecting/fila-b2b-leitura.ts`) também moram aqui quando não existem
 * em outro lugar: a tela os passa por `t()` por índice, e o guarda de espanhol
 * exige tradução de cada valor — "Reservado" e "Bloqueado (LGPD)" são os que
 * só esta tela usa.
 */
export const TEXTOS_FILA_B2B = {
  "Fila B2B": { es: "Cola B2B" },
  "O que está esperando, o que travou e o que já foi enviado — por tenant e por campanha.":
    { es: "Lo que está esperando, lo que se trabó y lo que ya se envió — por tenant y por campaña." },
  "Falha ao carregar a fila.": { es: "No se pudo cargar la cola." },
  "Carregando fila…": { es: "Cargando cola…" },
  "Contagem por estado": { es: "Conteo por estado" },
  Tenant: { es: "Tenant" },
  "Empresa, contato ou id do lead": { es: "Empresa, contacto o id del lead" },
  "Próximo envio": { es: "Próximo envío" },
  Travado: { es: "Trabado" },
  "Nenhum item na fila com estes filtros.": { es: "Ningún ítem en la cola con estos filtros." },
  "Nenhum item": { es: "Ningún ítem" },
  "Detalhe do item": { es: "Detalle del ítem" },
  "Carregando detalhe…": { es: "Cargando detalle…" },
  "Falha ao carregar o detalhe.": { es: "No se pudo cargar el detalle." },
  "Último erro": { es: "Último error" },
  "Sem eventos registrados.": { es: "Sin eventos registrados." },
  Reservado: { es: "Reservado" },
  "Bloqueado (LGPD)": { es: "Bloqueado (LGPD)" },
};
