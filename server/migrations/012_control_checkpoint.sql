-- Single-writer recovery checkpoint. Ciphertext authenticated by the application.
CREATE TABLE IF NOT EXISTS control_checkpoint (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  body TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
