-- RotaCerta — remove a tabela de eventos não utilizada.
-- Nenhum código lê ou grava em `events`; os índices caem junto.

DROP TABLE IF EXISTS events;
