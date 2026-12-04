-- RotaCerta — unicidade de código por rota

-- Fecha a corrida de MAX(code)+1 em addOrders. A migração 0004 já garantia
-- unicidade apenas para filiais; agora vale para todos os pedidos da rota.

-- Antes de criar o índice global, renomeia duplicados que possam ter sido
-- gravados pela corrida em versões anteriores. A primeira ocorrência de cada
-- (route_id, code) mantém o código; as demais recebem números acima do maior
-- código da rota.
WITH ranked AS (
  SELECT
    id,
    ROW_NUMBER() OVER (PARTITION BY route_id, code ORDER BY rowid) AS dup_rn,
    ROW_NUMBER() OVER (PARTITION BY route_id ORDER BY rowid) AS route_rn,
    MAX(CAST(substr(code, 3) AS INTEGER)) OVER (PARTITION BY route_id) AS max_n
  FROM orders
  WHERE kind = 'delivery'
),
renumber AS (
  SELECT id, 'P-' || printf('%03d', max_n + route_rn) AS code
  FROM ranked
  WHERE dup_rn > 1
)
UPDATE orders
SET code = (SELECT r.code FROM renumber r WHERE r.id = orders.id)
WHERE id IN (SELECT id FROM renumber);

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_route_code ON orders(route_id, code);

-- O índice parcial de 0004 fica redundante com o índice global acima.
DROP INDEX IF EXISTS idx_orders_branch_code;
