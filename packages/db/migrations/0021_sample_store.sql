-- Tienda de ejemplo (7-dic-2026): se abre sin WhatsApp, así que se marca para limitarla. No guarda
-- celulares reales de clientes, no cambia de nombre y nunca aparece en «Lo que debo» de nadie.
ALTER TABLE merchants ADD COLUMN sample boolean NOT NULL DEFAULT false;
