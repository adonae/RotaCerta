/* ============================================================
   RotaCerta — paradas fixas das filiais

   Fonte única usada pelo Worker ao criar/reparar rotas. A migração
   0004_route_branches.sql mantém a cópia histórica para backfill.
   ============================================================ */

export const BRANCH_STOPS = [
  {
    code: 'F-BAN',
    name: 'Loja Bancários',
    address:
      'Rua João Rodrigues Alves, Praça da Paz, 253 - Sl 03 - Jardim São Paulo, João Pessoa - PB, 58051-022',
    cep: '58051022',
    lat: -7.1466257,
    lng: -34.8484656
  },
  {
    code: 'F-MAN',
    name: 'Loja Manaíra',
    address:
      'Ed. Business Center - Av. Gov. Flávio Ribeiro Coutinho, 205 - Sl 105 - Manaíra, João Pessoa - PB, 58037-000',
    cep: '58037000',
    lat: -7.0975186,
    lng: -34.8353504
  }
];
