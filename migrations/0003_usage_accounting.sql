-- Usage accounting + quotas, see utils/usage.ts.
-- OPTIONAL: the tables are also created automatically (CREATE TABLE IF NOT EXISTS)
-- the first time they are needed, so applying this by hand is not required.
--   wrangler d1 execute <YOUR_DB_NAME> --file=./migrations/0003_usage_accounting.sql --remote

CREATE TABLE IF NOT EXISTS usage_counters (
  scope TEXT NOT NULL,            -- 'owner' | 'top' | 'site'
  k     TEXT NOT NULL,            -- username / top-level directory / ''
  bytes INTEGER NOT NULL DEFAULT 0,
  files INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, k)
);
CREATE TABLE IF NOT EXISTS usage_reservations (
  id           TEXT PRIMARY KEY,
  owner        TEXT NOT NULL,
  rkey         TEXT NOT NULL,
  kind         TEXT NOT NULL,     -- 'put' | 'mp' (multipart)
  bytes        INTEGER NOT NULL,
  credit_owner INTEGER NOT NULL DEFAULT 0,
  credit_site  INTEGER NOT NULL DEFAULT 0,
  received     INTEGER NOT NULL DEFAULT 0,
  expires      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_res_owner ON usage_reservations (owner, expires);
CREATE TABLE IF NOT EXISTS usage_quotas (
  owner TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS usage_meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
