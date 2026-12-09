-- Cloudflare D1 Free-Tier Edge Webhook FIFO Buffer (FR-WH-01)
CREATE TABLE IF NOT EXISTS edge_webhook_buffer (
  envelope_id         TEXT PRIMARY KEY,
  source              TEXT NOT NULL,
  received_at_ms      INTEGER NOT NULL,
  headers_json        TEXT NOT NULL,
  raw_body            TEXT NOT NULL,
  remote_ip           TEXT,
  path_token_verified INTEGER NOT NULL DEFAULT 1,
  created_at_ms       INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_edge_buffer_fifo
  ON edge_webhook_buffer (received_at_ms ASC, created_at_ms ASC);
