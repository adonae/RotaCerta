-- Motoboy responsável por cada rota.
-- Nome e telefone são copiados no momento da criação para preservar o histórico.

ALTER TABLE routes ADD COLUMN driver_name TEXT;
ALTER TABLE routes ADD COLUMN driver_phone TEXT;
