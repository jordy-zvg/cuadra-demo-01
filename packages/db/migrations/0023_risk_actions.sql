-- Descongelar y freno de emergencia sin tocar SQL (8-dic-2026). Cada acción queda registrada con quién
-- y por qué. Las diferencias con el proveedor que alguien ya revisó al descongelar no vuelven a congelar
-- (antes, la misma diferencia se volvía a detectar durante los 7 días que revisa la conciliación).
CREATE TABLE risk_actions (
  id bigserial PRIMARY KEY,
  merchant_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('descongelar', 'frenar', 'soltar_freno')),
  by_name text NOT NULL,
  reason text NOT NULL,
  reviewed jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX risk_actions_merchant_idx ON risk_actions (merchant_id, created_at);
CREATE TABLE reviewed_discrepancies (
  merchant_id text NOT NULL,
  provider text NOT NULL,
  transaction_id text NOT NULL,
  kind text NOT NULL,
  action_id bigint NOT NULL REFERENCES risk_actions (id),
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (merchant_id, provider, transaction_id, kind)
);
