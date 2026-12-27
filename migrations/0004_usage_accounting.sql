-- 用量统计与配额的表（可选：代码首次使用时会自动创建）
CREATE TABLE IF NOT EXISTS usage_objects (
  key     TEXT PRIMARY KEY,
  owner   TEXT NOT NULL,
  top     TEXT NOT NULL,
  bytes   INTEGER NOT NULL,
  files   INTEGER NOT NULL,
  present INTEGER NOT NULL DEFAULT 1 -- 0 = 回填期间的"已删除"占位
);

CREATE TABLE IF NOT EXISTS usage_counters (
  scope TEXT NOT NULL,           -- 'owner' | 'top' | 'site'
  k     TEXT NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0,
  files INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, k)
);

CREATE TABLE IF NOT EXISTS usage_reservations (
  id       TEXT PRIMARY KEY,
  owner    TEXT NOT NULL,
  rkey     TEXT NOT NULL,
  kind     TEXT NOT NULL,        -- 'put' | 'mp' | 'stage' | 'move' | 'journal'
  bytes    INTEGER NOT NULL,
  credit_owner INTEGER NOT NULL DEFAULT 0, -- 目录复制覆盖旧目标时的抵扣
  credit_site  INTEGER NOT NULL DEFAULT 0,
  declared INTEGER NOT NULL DEFAULT 0,     -- 分片：客户端声明的总大小
  created  INTEGER NOT NULL,
  expires  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_usage_res_key ON usage_reservations (rkey);

CREATE INDEX IF NOT EXISTS idx_usage_res_exp ON usage_reservations (kind, expires);

CREATE TABLE IF NOT EXISTS usage_parts (
  id   TEXT NOT NULL,
  part INTEGER NOT NULL,
  size INTEGER NOT NULL,
  PRIMARY KEY (id, part)
);

CREATE TABLE IF NOT EXISTS usage_part_tags (
  id   TEXT NOT NULL,
  part INTEGER NOT NULL,
  etag TEXT NOT NULL,
  size INTEGER NOT NULL,
  PRIMARY KEY (id, part, etag)
);

CREATE TABLE IF NOT EXISTS usage_quotas (owner TEXT PRIMARY KEY, bytes INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS usage_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);

