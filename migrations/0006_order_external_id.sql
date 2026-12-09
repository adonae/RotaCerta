-- RotaCerta — idempotência da integração com o sistema da loja

-- O sistema da loja envia o número do pedido (externalId). Repetir a mesma
-- chamada (retry de rede) não pode criar pedido duplicado na rota do dia.
ALTER TABLE orders ADD COLUMN external_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_external_id
  ON orders(external_id)
  WHERE external_id IS NOT NULL;
