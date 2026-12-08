-- Bloqueos del NIP que crecen (8-dic-2026). Antes: 5 intentos cada 15 min sin fin (unos 480 al día,
-- cerca de 1 en 3 de adivinar un NIP de 4 números en una semana). Ahora cada bloqueo cuenta para el
-- siguiente (15 min, 15 min, 1 h, 4 h, 24 h) y el historial solo se limpia al entrar bien cuando ya
-- pasaron 24 h desde el último bloqueo.
ALTER TABLE portal_accounts ADD COLUMN pin_locks integer NOT NULL DEFAULT 0;
ALTER TABLE portal_accounts ADD COLUMN pin_last_lock_at timestamptz;
