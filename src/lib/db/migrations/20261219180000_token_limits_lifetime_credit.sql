-- Add lifetime token credit (reset_interval = 'never') while preserving the per-metric
-- token-limit schema introduced by 20261129160131_api_key_token_limit_metrics.
--
-- The runner orders migrations by the numeric version prefix, so this file is dated after
-- 20261129160131 on purpose: on a fresh database the metrics migration runs first and this
-- one last. Dating it earlier made the metrics rebuild drop 'never' from the reset_interval
-- CHECK constraint on fresh installs, and made this rebuild drop the metric column on
-- upgraded databases (an upgraded database applies the pending file after the metrics
-- migration, so a rebuild that copies a fixed column list without metric loses it).
--
-- The ADD COLUMN is a no-op where the metrics migration already ran: the runner retries a
-- file that failed with "duplicate column name" without the ADD COLUMN statements whose
-- column already exists (migrationRunner/schemaState.ts), then replays the rebuild below.
-- It keeps this file self-sufficient for a database that has not reached the metrics
-- migration yet (both paths converge on the same final schema).
--
-- Child rows are backed up because DROP TABLE cascades under foreign_keys=ON.

ALTER TABLE api_key_token_limits ADD COLUMN metric TEXT NOT NULL DEFAULT 'total';

DROP TABLE IF EXISTS temp.aktl_lifetime_counters;
DROP TABLE IF EXISTS temp.aktl_lifetime_reset_logs;
CREATE TEMP TABLE aktl_lifetime_counters AS SELECT * FROM api_key_token_counters;
CREATE TEMP TABLE aktl_lifetime_reset_logs AS SELECT * FROM api_key_token_limit_reset_logs;

CREATE TABLE IF NOT EXISTS api_key_token_limits_lifetime (
  id              TEXT PRIMARY KEY,
  api_key_id      TEXT NOT NULL,
  scope_type      TEXT NOT NULL CHECK (scope_type IN ('model', 'provider', 'global')),
  scope_value     TEXT NOT NULL DEFAULT '',
  metric          TEXT NOT NULL DEFAULT 'total' CHECK (metric IN ('total', 'input', 'output')),
  token_limit     INTEGER NOT NULL CHECK (token_limit >= 0 AND (metric != 'total' OR token_limit > 0)),
  reset_interval  TEXT NOT NULL DEFAULT 'monthly' CHECK (reset_interval IN ('daily', 'weekly', 'monthly', 'never')),
  reset_time      TEXT,
  enabled         INTEGER NOT NULL DEFAULT 1,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (api_key_id, scope_type, scope_value, reset_interval, metric)
);

INSERT OR IGNORE INTO api_key_token_limits_lifetime
  (id, api_key_id, scope_type, scope_value, metric, token_limit, reset_interval, reset_time,
   enabled, created_at, updated_at)
SELECT id, api_key_id, scope_type, scope_value, metric, token_limit, reset_interval, reset_time,
       enabled, created_at, updated_at
FROM api_key_token_limits;

DROP TABLE api_key_token_limits;

ALTER TABLE api_key_token_limits_lifetime RENAME TO api_key_token_limits;

CREATE INDEX IF NOT EXISTS idx_aktl_api_key_id ON api_key_token_limits (api_key_id);

INSERT OR IGNORE INTO api_key_token_counters (limit_id, window_start, tokens_used, updated_at)
SELECT limit_id, window_start, tokens_used, updated_at FROM temp.aktl_lifetime_counters;

INSERT OR IGNORE INTO api_key_token_limit_reset_logs (id, limit_id, reset_at, prev_tokens, window_start)
SELECT id, limit_id, reset_at, prev_tokens, window_start FROM temp.aktl_lifetime_reset_logs;

DROP TABLE temp.aktl_lifetime_counters;
DROP TABLE temp.aktl_lifetime_reset_logs;
