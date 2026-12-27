// 用量统计与配额（D1 账本 + 计数器 + 预留）。设计说明见 README "存储用量与配额"。
//
// 模型：
//   - usage_objects：逐对象账本（key → 归属、大小）。
//   - usage_counters：账本按 账户 / 顶层目录 / 全站 的合计，和账本在同一个
//     事务（db.batch）里增减，所以两者恒等。
//   - 账本不靠"加减增量"维护，而是"同步"：R2 操作之后读一次 R2 的现状写进账本，
//     写完再读一次，变了就重做（syncKeys）。重复删除、并发覆盖、删后重建、
//     COPY/MOVE 半途失败，最后一个同步者看到的就是 R2 的最终状态，不会多扣漏记。
//   - usage_reservations：写入前原子预留（单条 INSERT…SELECT…WHERE）。占用口径 =
//     计数器 + Σ(每个 key 上未过期预留合计 − 该 key 现有对象大小，下限 0)。
//
// 归属：新对象带 fd-owner=<用户名>；没有戳的旧文件归 ""（未归属），只计全站和
// 目录合计。计入账本的对象：所有用户文件（含非空的 _$folder$）、缩略图、DAV 暂存
// 对象。分享记录和签名密钥由服务端生成、大小和条数有界，不计。
//
// 故障策略：没有 D1 → 不统计、不限额；D1 出错 → 默认 fail-open 并大声记日志，
// QUOTA_FAIL_CLOSED=true 时 503。账本尚未回填完时，净新增写入一律 503
//（删除和缩小照常），除非显式设 QUOTA_ALLOW_UNINITIALIZED=true。

import { INTERNAL_PREFIX, FOLDER_MARKER, isInternalPath, isThumbnailKey } from "./auth";
import { rawEtagOf } from "./etag";

export const OWNER_META = "fd-owner";
export const FREE_TIER_BYTES = 10_000_000_000; // R2 免费额度 10 GB-月（十进制）
export const DEFAULT_SITE_QUOTA = 9_000_000_000; // 默认全站上限：留 1 GB 余量
export const STAGING_PREFIX = INTERNAL_PREFIX + "staging/";

const PUT_TTL = 10 * 60; // 单次写入预留的有效期；请求存活期间由心跳续期
const PUT_MAX_AGE = 6 * 3600; // 心跳续期的绝对期限
const MP_CREATE_TTL = 3600; // 分片上传：还没收到任何分片时
export const MULTIPART_TTL = 24 * 3600; // 收到分片后，每片续期
const MP_MAX_AGE = 7 * 24 * 3600; // 分片上传的绝对期限
const SWEEP_GRACE = 3600; // 顺手清理只处理过期超过 1 小时的分片上传（管理员 sweep 无宽限）
const SCAN_PAGES_PER_CALL = 20; // 管理员对账单次请求最多扫描的页数（可用 cursor 续扫）
const MAX_PENDING_UPLOADS = 20; // 每账户同时进行中的分片上传上限

const DDL = [
  `CREATE TABLE IF NOT EXISTS usage_objects (
    key     TEXT PRIMARY KEY,
    owner   TEXT NOT NULL,
    top     TEXT NOT NULL,
    bytes   INTEGER NOT NULL,
    files   INTEGER NOT NULL,
    present INTEGER NOT NULL DEFAULT 1 -- 0 = 回填期间的"已删除"占位
  )`,
  `CREATE TABLE IF NOT EXISTS usage_counters (
    scope TEXT NOT NULL,           -- 'owner' | 'top' | 'site'
    k     TEXT NOT NULL,
    bytes INTEGER NOT NULL DEFAULT 0,
    files INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (scope, k)
  )`,
  `CREATE TABLE IF NOT EXISTS usage_reservations (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_usage_res_key ON usage_reservations (rkey)`,
  `CREATE INDEX IF NOT EXISTS idx_usage_res_exp ON usage_reservations (kind, expires)`,
  `CREATE TABLE IF NOT EXISTS usage_parts (
    id   TEXT NOT NULL,
    part INTEGER NOT NULL,
    size INTEGER NOT NULL,
    PRIMARY KEY (id, part)
  )`,
  // R2 确认收下的分片：etag → 大小。完成时只认这里有记录的 (分片号, etag)
  `CREATE TABLE IF NOT EXISTS usage_part_tags (
    id   TEXT NOT NULL,
    part INTEGER NOT NULL,
    etag TEXT NOT NULL,
    size INTEGER NOT NULL,
    PRIMARY KEY (id, part, etag)
  )`,
  `CREATE TABLE IF NOT EXISTS usage_quotas (owner TEXT PRIMARY KEY, bytes INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS usage_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
];

const tableReady = new WeakMap<object, Promise<void>>();

export function usageDb(env: any): any | null {
  return env && env.DB ? env.DB : null;
}

export async function ensureUsageTables(db: any): Promise<void> {
  let p = tableReady.get(db);
  if (!p) {
    p = db.batch(DDL.map((s) => db.prepare(s))).then(() => undefined);
    tableReady.set(db, p);
    p.catch(() => tableReady.delete(db));
  }
  return p;
}

export const nowSec = () => Math.floor(Date.now() / 1000);

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

export function parseSize(v: unknown): number | null | undefined {
  // undefined = 未配置；null = 明确关闭；number = 字节数
  if (v === undefined || v === null || String(v).trim() === "") return undefined;
  const s = String(v).trim().toLowerCase();
  if (s === "off" || s === "none" || s === "unlimited") return null;
  const m = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb|kib|mib|gib|tib)?$/.exec(s);
  if (!m) return undefined;
  const mult: Record<string, number> = {
    b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4,
  };
  return Math.floor(parseFloat(m[1]) * (mult[m[2] || "b"] || 1));
}

const intEnv = (v: unknown, dflt: number, min: number): number => {
  const s = String(v ?? "").trim();
  return /^\d+$/.test(s) ? Math.max(min, parseInt(s, 10)) : dflt;
};

export interface QuotaConfig {
  site: number | null; // null = 不限
  userDefault: number | null;
  adminExempt: boolean;
  failClosed: boolean;
  allowUninitialized: boolean;
  maxPending: number;
  // 以下为运维/测试调节项
  backfillPages: number;
  backfillPageSize: number;
  resyncKeys: number;
  stagingMaxAge: number;
  heartbeat: number;
}

export function quotaConfig(env: any): QuotaConfig {
  const site = parseSize(env?.QUOTA_SITE_BYTES);
  const user = parseSize(env?.QUOTA_USER_BYTES);
  const on = (v: unknown) => String(v ?? "").toLowerCase() === "true";
  return {
    site: site === undefined ? DEFAULT_SITE_QUOTA : site,
    userDefault: user === undefined ? null : user,
    adminExempt: String(env?.QUOTA_ADMIN_EXEMPT ?? "true").toLowerCase() !== "false",
    failClosed: on(env?.QUOTA_FAIL_CLOSED),
    allowUninitialized: on(env?.QUOTA_ALLOW_UNINITIALIZED),
    maxPending: intEnv(env?.QUOTA_MAX_PENDING_UPLOADS, MAX_PENDING_UPLOADS, 1),
    backfillPages: intEnv(env?.QUOTA_BACKFILL_PAGES, 5, 1),
    backfillPageSize: Math.min(1000, intEnv(env?.QUOTA_BACKFILL_PAGE_SIZE, 1000, 1)),
    resyncKeys: intEnv(env?.QUOTA_RESYNC_KEYS, 200, 1),
    stagingMaxAge: intEnv(env?.QUOTA_STAGING_MAX_AGE, 24 * 3600, 0),
    heartbeat: intEnv(env?.QUOTA_HEARTBEAT_SECONDS, 60, 1),
  };
}

// Content-Length 严格解析：没有该头 → null；负数/小数/重复/非数字/超出安全整数 → NaN
export function parseContentLength(headers: Headers): number | null {
  const v = headers.get("content-length");
  if (v === null) return null;
  if (!/^\d+$/.test(v)) return NaN;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : NaN;
}

// ---------------------------------------------------------------------------
// 对象分类
// ---------------------------------------------------------------------------

export const isMarkerKey = (key: string) => key.split("/").pop() === FOLDER_MARKER;

// 该对象是否计入账本
export function isCounted(key: string): boolean {
  if (isInternalPath(key)) return isThumbnailKey(key) || key.startsWith(STAGING_PREFIX);
  return true;
}

export function topOf(key: string): string {
  if (isInternalPath(key)) return INTERNAL_PREFIX.slice(0, -1);
  const i = key.indexOf("/");
  return i < 0 ? "" : key.slice(0, i);
}

// 对外隐藏 fd-owner（目录列表会把 customMetadata 原样给读者，不能泄露账户名）
export function publicMeta(meta: any): any {
  if (!meta || typeof meta !== "object" || !(OWNER_META in meta)) return meta;
  const { [OWNER_META]: _omit, ...rest } = meta;
  return rest;
}

interface Row { k: string; o: string; t: string; b: number; f: number; p: number }

function rowOf(key: string, obj: any | null): Row {
  if (!obj) return { k: key, o: "", t: topOf(key), b: 0, f: 0, p: 0 };
  const o = obj.customMetadata?.[OWNER_META];
  const size = Number(obj.size) || 0;
  return { k: key, o: typeof o === "string" ? o : "", t: topOf(key), b: size, f: isMarkerKey(key) && size === 0 ? 0 : 1, p: 1 };
}

// ---------------------------------------------------------------------------
// 账本写入（全部用 json_each，语句条数与 key 数无关）
// ---------------------------------------------------------------------------

const KEYS = `(SELECT json_extract(value, '$.k') FROM json_each(?1))`;
const COL = (c: string) => `json_extract(value, '$.${c}')`;
const INSERT_ROWS = `INSERT OR IGNORE INTO usage_objects (key, owner, top, bytes, files, present)
  SELECT ${COL("k")}, ${COL("o")}, ${COL("t")}, ${COL("b")}, ${COL("f")}, ?2 FROM json_each(?1)`;

// 把账本里选中行的合计（按 sign）记到计数器上
function contrib(db: any, where: string, sign: 1 | -1, args: any[]): any[] {
  const tail = ` ON CONFLICT(scope, k) DO UPDATE SET bytes = bytes + excluded.bytes, files = files + excluded.files`;
  const one = (scope: string, k: string, group: string) =>
    db
      .prepare(
        `INSERT INTO usage_counters (scope, k, bytes, files)
         SELECT '${scope}', ${k}, ${sign} * SUM(bytes), ${sign} * SUM(files) FROM usage_objects WHERE ${where} GROUP BY ${group}${tail}`
      )
      .bind(...args);
  return [one("owner", "owner", "owner"), one("top", "top", "top"), one("site", "''", "present")];
}

const NOT_READY = `NOT EXISTS (SELECT 1 FROM usage_meta WHERE k = 'ledger_ready')`;

// 用给定的现状覆盖账本里这些 key。extra：同一事务里要执行的语句（删预留等）。
async function applyRows(db: any, rows: Row[], extra: any[] = []): Promise<void> {
  const counted = rows.filter((r) => isCounted(r.k));
  const stmts: any[] = [];
  if (counted.length) {
    const all = JSON.stringify(counted);
    const present = JSON.stringify(counted.filter((r) => r.p === 1));
    const gone = JSON.stringify(counted.filter((r) => r.p === 0));
    stmts.push(...contrib(db, `present = 1 AND key IN ${KEYS}`, -1, [all]));
    stmts.push(db.prepare(`DELETE FROM usage_objects WHERE key IN ${KEYS}`).bind(all));
    stmts.push(db.prepare(INSERT_ROWS).bind(present, 1));
    stmts.push(...contrib(db, `present = 1 AND key IN ${KEYS}`, 1, [all]));
    // 回填期间的删除要留占位，免得回填用删除前的列表把它插回来
    stmts.push(db.prepare(`${INSERT_ROWS.replace("FROM json_each(?1)", `FROM json_each(?1) WHERE ${NOT_READY}`)}`).bind(gone, 0));
  }
  stmts.push(...extra);
  if (stmts.length) await db.batch(stmts);
}

// R2 按 UTF-8 字节序排列 key（和按码点比较一致，和 JS 默认的 UTF-16 序不同）
function keyCmp(a: string, b: string): number {
  const x = Array.from(a), y = Array.from(b);
  for (let i = 0; i < x.length && i < y.length; i++) {
    const d = x[i].codePointAt(0)! - y[i].codePointAt(0)!;
    if (d) return d;
  }
  return x.length - y.length;
}

// 读 R2 现状（keys 已按 keyCmp 排序）。R2 调用次数只取决于 key 的个数，和桶多大无关：
// 从下一个待查 key 之前开始列一页，页尾之前的 key 全部有了结论（列过去了还没见到就是
// 不存在）；一页只解决了不到 3 个，接下来 8 个改用逐个 head。每轮调用 ≤ ⌊9n/8⌋+1。
const PRODUCTIVE = 3;
const HEAD_RUN = 8;
async function currentRows(bucket: any, keys: string[]): Promise<Row[]> {
  const rows: Row[] = [];
  const heads = async (count: number) => {
    const part = keys.slice(rows.length, rows.length + count);
    rows.push(...(await Promise.all(part.map(async (k) => rowOf(k, await bucket.head(k))))));
  };
  while (rows.length < keys.length) {
    if (keys.length - rows.length <= HEAD_RUN) {
      await heads(HEAD_RUN);
      break;
    }
    // 去掉末字符得到一个排在该 key 之前的起点
    const before = Array.from(keys[rows.length]).slice(0, -1).join("");
    const list: any = await bucket.list({ startAfter: before || undefined, include: ["customMetadata"] });
    const found = new Map<string, any>((list.objects || []).map((o: any) => [o.key, o]));
    const tail = list.objects?.length ? list.objects[list.objects.length - 1].key : null;
    let resolved = 0;
    while (rows.length < keys.length && (!list.truncated || (tail !== null && keyCmp(keys[rows.length], tail) <= 0))) {
      const k = keys[rows.length];
      rows.push(rowOf(k, found.get(k) || null));
      resolved++;
    }
    if (resolved < PRODUCTIVE) await heads(HEAD_RUN);
  }
  return rows;
}

async function markDirtyDb(db: any): Promise<void> {
  try {
    await db.prepare("INSERT OR REPLACE INTO usage_meta (k, v) VALUES ('dirty', ?1)").bind(String(nowSec())).run();
  } catch {}
}

export interface Held { id: string; key: string }

const releaseStmts = (db: any, held: Held[]): any[] =>
  held.flatMap((h) => [
    db.prepare("DELETE FROM usage_reservations WHERE id = ?1 AND rkey = ?2").bind(h.id, h.key),
    ...["usage_parts", "usage_part_tags"].map((t) =>
      db.prepare(`DELETE FROM ${t} WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM usage_reservations WHERE id = ?1)`).bind(h.id)),
  ]);

// 把账本同步到 R2 现状，并（在同一事务里）删掉 done 里的预留。
// 写完再读一次 R2，变了就重做——见文件头。返回 false = 没同步成（预留保留）。
export async function syncKeys(bucket: any, db: any, keys: string[], done: Held[] = []): Promise<boolean> {
  try {
    await ensureUsageTables(db);
    const uniq = [...new Set(keys)].filter(isCounted).sort(keyCmp);
    if (!uniq.length) {
      if (done.length) await db.batch(releaseStmts(db, done));
      return true;
    }
    for (let i = 0; i < uniq.length; i += 500) {
      const chunk = uniq.slice(i, i + 500);
      const last = i + 500 >= uniq.length;
      let rows = await currentRows(bucket, chunk);
      for (let attempt = 0; ; attempt++) {
        await applyRows(db, rows, last ? releaseStmts(db, done) : []);
        const again = await currentRows(bucket, chunk);
        if (JSON.stringify(again) === JSON.stringify(rows)) break;
        rows = again;
        if (attempt >= 6) { await applyRows(db, rows); await markDirtyDb(db); break; }
      }
    }
    return true;
  } catch (e) {
    console.error("[usage] 更新账本失败（运行对账扫描修正）：", e);
    await markDirtyDb(db);
    return false;
  }
}

// ---------------------------------------------------------------------------
// 回填（分页、可续传）
// ---------------------------------------------------------------------------

const readyMemo = new WeakSet<object>();

async function metaGet(db: any, k: string): Promise<string | null> {
  const r: any = await db.prepare("SELECT v FROM usage_meta WHERE k = ?1").bind(k).first();
  return r ? r.v : null;
}

async function insertMissing(db: any, rows: Row[], extra: any[], first: any[] = []): Promise<void> {
  const json = JSON.stringify(rows.filter((r) => isCounted(r.k)));
  await db.batch([
    ...first,
    db.prepare(INSERT_ROWS).bind(json, 2), // 2 = 本次新插入、尚未计数
    ...contrib(db, "present = 2", 1, []),
    db.prepare("UPDATE usage_objects SET present = 1 WHERE present = 2"),
    ...extra,
  ]);
}

// 回填租约 "<时间戳>:<持有者>"。超过 60 秒没续期可被别人接手。
const LEASE_SECONDS = 60;

// 事务守卫：不再持有租约、或账本已经就绪时，让整个 batch 失败回滚（v 是 NOT NULL）。
const leaseGuard = (db: any, token: string) =>
  db.prepare(`INSERT INTO usage_meta (k, v) SELECT 'backfill_guard', NULL
    WHERE NOT EXISTS (SELECT 1 FROM usage_meta WHERE k = 'backfill_lease' AND v = ?1)
       OR EXISTS (SELECT 1 FROM usage_meta WHERE k = 'ledger_ready')`).bind(token);

// 返回账本是否可用。每个请求最多推进 backfillPages 页。
export async function ensureLedger(env: any, bucket: any, db: any): Promise<boolean> {
  if (readyMemo.has(db)) return true;
  try {
    await ensureUsageTables(db);
    const cfg = quotaConfig(env);
    const holder = crypto.randomUUID();
    let token = "";
    for (let wait = 0; ; wait++) {
      if ((await metaGet(db, "ledger_ready")) === "1") { readyMemo.add(db); return true; }
      const now = nowSec();
      token = `${now}:${holder}`;
      const lease = await db
        .prepare(`INSERT INTO usage_meta (k, v) VALUES ('backfill_lease', ?1)
          ON CONFLICT(k) DO UPDATE SET v = ?1 WHERE CAST(v AS INTEGER) < ?2`)
        .bind(token, now - LEASE_SECONDS)
        .run();
      if (lease.meta?.changes === 1) break;
      if (wait >= 30) return false; // 别的请求在回填：最多等约 3 秒
      await new Promise((r) => setTimeout(r, 100));
    }
    try {
      // 拿到租约后再看一次：别人可能刚在我们两步之间回填完
      if ((await metaGet(db, "ledger_ready")) === "1") { readyMemo.add(db); return true; }
      let cursor = (await metaGet(db, "backfill_cursor")) || undefined;
      for (let page = 0; page < cfg.backfillPages; page++) {
        const list: any = await bucket.list({ cursor, limit: cfg.backfillPageSize, include: ["customMetadata"] });
        const rows = (list.objects || []).map((o: any) => rowOf(o.key, o));
        const done = !list.truncated;
        const renewed = `${nowSec()}:${holder}`;
        const extra = done
          ? [
              db.prepare("INSERT OR REPLACE INTO usage_meta (k, v) VALUES ('ledger_ready', '1')"),
              db.prepare("INSERT OR REPLACE INTO usage_meta (k, v) VALUES ('last_reconcile', ?1)").bind(String(nowSec())),
              db.prepare("DELETE FROM usage_meta WHERE k = 'backfill_cursor'"),
              db.prepare("DELETE FROM usage_objects WHERE present = 0"),
            ]
          : [db.prepare("INSERT OR REPLACE INTO usage_meta (k, v) VALUES ('backfill_cursor', ?1)").bind(list.cursor)];
        // 守卫、续期、写行、推进游标在同一个事务里：丢了租约就什么都不写
        await insertMissing(db, rows, extra, [
          leaseGuard(db, token),
          db.prepare("UPDATE usage_meta SET v = ?1 WHERE k = 'backfill_lease'").bind(renewed),
        ]);
        token = renewed;
        if (done) { readyMemo.add(db); return true; }
        cursor = list.cursor;
      }
      return false;
    } finally {
      await db.prepare("DELETE FROM usage_meta WHERE k = 'backfill_lease' AND v = ?1").bind(token).run();
    }
  } catch (e) {
    console.error("[usage] 回填失败：", e);
    return false;
  }
}

// ---------------------------------------------------------------------------
// 上下文 / 预留
// ---------------------------------------------------------------------------

export interface Acct {
  db: any;
  bucket: any;
  owner: string;
  exempt: boolean; // 账户配额豁免（管理员）
  ready: boolean; // 账本是否回填完成
  cfg: QuotaConfig;
}

export interface Refusal {
  ok: false;
  status: 409 | 429 | 507 | 503;
  body: {
    error: string;
    code: "quota_exceeded" | "accounting_unavailable" | "accounting_initializing" | "too_many_uploads" | "parts_unrecorded";
    scope?: "user" | "site";
    used?: number;
    limit?: number;
    needed?: number;
  };
}
export type Reserved = { ok: true; id: string | null };
// 类型守卫：tsconfig 没开 strict，字面量判别联合不会自动收窄
export function isRefusal(x: { ok: boolean }): x is Refusal {
  return x.ok === false;
}

const fmt = (n: number) => {
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let x = n;
  while (x >= 1000 && i < u.length - 1) { x /= 1000; i++; }
  return (i === 0 ? String(Math.round(x)) : x.toFixed(x >= 100 ? 0 : 1)) + " " + u[i];
};

function degraded(a: Acct, e: unknown, what: string): Reserved | Refusal {
  console.error(`[usage] ${what} 失败，${a.cfg.failClosed ? "拒绝写入（QUOTA_FAIL_CLOSED）" : "本次写入未检查配额（fail-open）"}：`, e);
  if (a.cfg.failClosed) {
    return { ok: false, status: 503, body: { error: "配额服务暂不可用，请稍后重试", code: "accounting_unavailable" } };
  }
  return { ok: true, id: null };
}

// ?1 id ?2 owner ?3 rkey ?4 bytes ?5 expires ?6 now ?7 exempt ?8 userDefault
// ?9 siteLimit ?10 kind ?11 账本可用 ?12 分片并发上限 ?13 declared ?14 credit_owner ?15 credit_site
// pending（?16 分片号、?17 大小）：还没记下的这一片，和已记录的分片在同一条语句里合计
function reserveSql(fromParts: boolean, pending = false): string {
  const B = pending
    ? `MAX(COALESCE((SELECT declared FROM usage_reservations WHERE id = ?1), 0),
        (SELECT COALESCE(SUM(size), 0) FROM usage_parts WHERE id = ?1 AND part <> ?16)
        + MAX(COALESCE((SELECT size FROM usage_parts WHERE id = ?1 AND part = ?16), 0), ?17))`
    : fromParts
    ? `MAX(COALESCE((SELECT declared FROM usage_reservations WHERE id = ?1), 0), (SELECT COALESCE(SUM(size), 0) FROM usage_parts WHERE id = ?1))`
    : `?4`;
  const active = `r.expires > ?6 AND r.id <> ?1`;
  // 抵扣分三类：mp 分片与旧对象并存占空间，不抵扣；move 抵扣"源还在账本里的字节"
  // （源被并发删掉后，这笔预留就按全额占额度）；其余抵扣同名旧对象。
  const cls = (k: string) => `(CASE WHEN ${k} IN ('mp', 'move') THEN ${k} ELSE 'put' END)`;
  // 一个 scope 的"增量 ≤ 0 或 放得下"
  const fits = (mine: string, objOwner: string, credit: string, newCredit: string, counter: string, limit: string) => {
    const L = (keyExpr: string, kindExpr: string) => `(CASE ${kindExpr}
      WHEN 'mp' THEN 0
      WHEN 'move' THEN COALESCE((SELECT SUM(o.bytes) FROM usage_objects o
        WHERE (o.key = ${keyExpr} OR (o.key >= ${keyExpr} || '/' AND o.key < ${keyExpr} || '0')) AND o.present = 1${objOwner}), 0)
      ELSE COALESCE((SELECT o.bytes FROM usage_objects o WHERE o.key = ${keyExpr} AND o.present = 1${objOwner}), 0) END)`;
    const others = `COALESCE((SELECT SUM(MAX(r.bytes - r.${credit}, 0)) FROM usage_reservations r WHERE r.rkey = ?3 AND ${cls("r.kind")} = ${cls("?10")} AND ${active}${mine}), 0)`;
    const delta = `(MAX(${others} + MAX(${B} - ${newCredit}, 0) - ${L("?3", "?10")}, 0) - MAX(${others} - ${L("?3", "?10")}, 0))`;
    const used = `(COALESCE((SELECT bytes FROM usage_counters WHERE ${counter}), 0)
      + COALESCE((SELECT SUM(MAX(g.b - ${L("g.rkey", "g.c")}, 0)) FROM (SELECT r.rkey, ${cls("r.kind")} AS c, SUM(MAX(r.bytes - r.${credit}, 0)) AS b
          FROM usage_reservations r WHERE ${active}${mine} GROUP BY r.rkey, c) g), 0))`;
    return `(${delta} <= 0 OR ${limit} IS NULL OR (?11 = 1 AND ${used} + ${delta} <= ${limit}))`;
  };
  const userLimit = `(CASE WHEN ?7 = 1 THEN NULL ELSE COALESCE((SELECT bytes FROM usage_quotas WHERE owner = ?2), ?8) END)`;
  return `INSERT INTO usage_reservations (id, owner, rkey, kind, bytes, credit_owner, credit_site, declared, created, expires)
    SELECT ?1, ?2, ?3, ?10, ${B}, ?14, ?15, ?13, ?6, ?5
    WHERE ${fits(" AND r.owner = ?2", " AND o.owner = ?2", "credit_owner", "?14", "scope = 'owner' AND k = ?2", userLimit)}
      AND ${fits("", "", "credit_site", "?15", "scope = 'site' AND k = ''", "?9")}
      AND (?10 <> 'mp' OR EXISTS (SELECT 1 FROM usage_reservations WHERE id = ?1 AND expires > ?6)
           OR (SELECT COUNT(*) FROM usage_reservations r WHERE r.owner = ?2 AND r.kind = 'mp' AND ${active}) < ?12)
      AND (?10 <> 'move' OR NOT EXISTS (SELECT 1 FROM usage_reservations r WHERE r.kind = 'move' AND ${active}
           AND (r.rkey = ?3 OR substr(?3, 1, length(r.rkey) + 1) = r.rkey || '/' OR substr(r.rkey, 1, length(?3) + 1) = ?3 || '/')))
    ON CONFLICT(id) DO UPDATE SET bytes = excluded.bytes, expires = excluded.expires,
        credit_owner = excluded.credit_owner, credit_site = excluded.credit_site
      WHERE usage_reservations.owner = excluded.owner AND usage_reservations.rkey = excluded.rkey`;
}

export interface ReserveParams {
  id: string;
  key: string;
  bytes: number;
  // move：MOVE 对源路径的独占登记；journal：COPY/MOVE 目标的登记（0 字节），
  // 请求中途死掉时清理任务凭它重新清点
  kind: "put" | "mp" | "stage" | "move" | "journal";
  ttl: number;
  declared?: number;
  creditOwner?: number;
  creditSite?: number;
  fromParts?: boolean; // 分片：按已记录分片合计（不低于声明值）
  pending?: { part: number; size: number }; // 分片：正要记下的这一片
}

function reserveStmt(a: Acct, p: ReserveParams): any {
  const now = nowSec();
  const stage = p.kind === "stage"; // 暂存副本：只受全站上限约束
  const owner = stage ? "" : a.owner;
  const unlimited = a.cfg.allowUninitialized ? 1 : 0;
  const extra = p.pending ? [p.pending.part, p.pending.size] : [];
  return a.db
    .prepare(reserveSql(!!p.fromParts, !!p.pending))
    .bind(p.id, owner, p.key, Math.max(0, Math.floor(p.bytes)), now + p.ttl, now, stage || a.exempt ? 1 : 0, a.cfg.userDefault,
      a.cfg.site, p.kind, a.ready || unlimited ? 1 : 0, a.cfg.maxPending, p.declared || 0, p.creditOwner || 0, p.creditSite || 0, ...extra);
}

// 仅用于生成拒绝信息（非原子的诊断查询，不影响判定结果）
async function explain(a: Acct, p: ReserveParams): Promise<Refusal> {
  const one = async (sql: string, ...args: any[]) => ((await a.db.prepare(sql).bind(...args).first()) as any)?.v ?? 0;
  const now = nowSec();
  const needed = Math.max(0, p.bytes - (p.creditOwner || 0));
  if (!a.ready && !a.cfg.allowUninitialized) {
    return { ok: false, status: 503, body: { error: "用量统计正在初始化，暂时不能新增内容（删除和缩小不受影响），请稍后重试", code: "accounting_initializing" } };
  }
  if (p.kind === "mp") {
    const n = await one("SELECT COUNT(*) AS v FROM usage_reservations WHERE owner = ?1 AND kind = 'mp' AND expires > ?2 AND id <> ?3", a.owner, now, p.id);
    if (n >= a.cfg.maxPending) return { ok: false, status: 429, body: { error: "同时进行中的分片上传过多，请稍后重试", code: "too_many_uploads" } };
  }
  const limit = a.exempt || p.kind === "stage" ? null : await quotaFor(a, a.owner);
  if (limit !== null) {
    const used =
      (await one("SELECT bytes AS v FROM usage_counters WHERE scope = 'owner' AND k = ?1", a.owner)) +
      (await one("SELECT COALESCE(SUM(bytes), 0) AS v FROM usage_reservations WHERE owner = ?1 AND kind <> 'move' AND expires > ?2 AND id <> ?3", a.owner, now, p.id));
    if (used + needed > limit) {
      return {
        ok: false, status: 507,
        body: { error: `存储配额不足：账户已用 ${fmt(used)} / 配额 ${fmt(limit)}，本次需要 ${fmt(needed)}`, code: "quota_exceeded", scope: "user", used, limit, needed },
      };
    }
  }
  // 全站口径不向任何调用方透露合计数字
  return { ok: false, status: 507, body: { error: "全站存储空间不足，请联系管理员", code: "quota_exceeded", scope: "site", needed } };
}

export async function reserve(a: Acct, p: ReserveParams): Promise<Reserved | Refusal> {
  try {
    const res = await reserveStmt(a, p).run();
    if (res.meta && res.meta.changes === 1) return { ok: true, id: p.id };
    return await explain(a, p);
  } catch (e) {
    return degraded(a, e, "预留配额");
  }
}

// 提交前确认预留仍然有效；过期了就重新原子申请（放不下则拒绝）。
export async function confirm(a: Acct, p: ReserveParams): Promise<Reserved | Refusal> {
  try {
    const res = await a.db
      .prepare("UPDATE usage_reservations SET expires = ?2 WHERE id = ?1 AND expires > ?3 AND rkey = ?4")
      .bind(p.id, nowSec() + p.ttl, nowSec(), p.key)
      .run();
    if (res.meta && res.meta.changes === 1) return { ok: true, id: p.id };
  } catch (e) {
    return degraded(a, e, "确认配额预留");
  }
  return reserve(a, p);
}

// 请求存活期间给预留续期（有绝对期限）。返回停止函数。
export function heartbeat(a: Acct, held: (Held | null)[]): () => void {
  const list = held.filter(Boolean) as Held[];
  if (!list.length) return () => {};
  const timer = setInterval(() => {
    const now = nowSec();
    for (const h of list) {
      a.db.prepare("UPDATE usage_reservations SET expires = ?2 WHERE id = ?1 AND expires > ?3 AND created > ?4")
        .bind(h.id, now + PUT_TTL, now, now - PUT_MAX_AGE).run().catch(() => {});
    }
  }, a.cfg.heartbeat * 1000);
  return () => clearInterval(timer);
}

// 释放预留前一律先按 R2 现状清点目标：对象可能已经落地（比如分片已完成但记账没写进去）。
// 清点失败则预留保留，由清理任务重试。
export async function release(a: Acct, held: Held | null): Promise<void> {
  if (held) await syncKeys(a.bucket, a.db, [held.key], [held]);
}

export function refusalResponse(r: Refusal, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(r.body), {
    status: r.status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra },
  });
}

// R2 条件写入：目标原来不存在 → 只允许创建；存在 → 只允许覆盖读到的那一版（原始 etag）
export function onlyIfFor(existing: any | null): Record<string, string> {
  return existing ? { etagMatches: rawEtagOf(existing) } : { etagDoesNotMatch: "*" };
}

// 单对象写入的完整流程（UI PUT、DAV PUT、离线下载、缩略图）。
// doPut 返回 null = 条件不满足（并发写入输了）。
export async function guardedPut(
  a: Acct | null,
  key: string,
  size: number,
  isCreate: boolean,
  doPut: () => Promise<any>
): Promise<{ refusal: Refusal } | { refusal: null; obj: any }> {
  if (!a || !isCounted(key)) return { refusal: null, obj: await doPut() };
  const p: ReserveParams = { id: crypto.randomUUID(), key, bytes: size, kind: "put", ttl: PUT_TTL };
  // 账本还没回填完时先把目标本身记进去，否则"缩小覆盖"会被当成新增
  if (!a.ready) await syncKeys(a.bucket, a.db, [key]);
  const r = await reserve(a, p);
  if (isRefusal(r)) return { refusal: r };
  const held = (r as Reserved).id ? { id: p.id, key } : null;
  const stop = heartbeat(a, [held]);
  let obj: any;
  try {
    obj = await doPut();
  } catch (e) {
    await syncKeys(a.bucket, a.db, [key], held ? [held] : []);
    throw e;
  } finally {
    stop();
  }
  if (!obj) {
    await release(a, held);
    return { refusal: null, obj };
  }
  if (held) {
    // 实际落盘比预留的大（理论上被 capStream 挡住）：按实际大小重新申请
    const c = obj.size > p.bytes ? await reserve(a, { ...p, bytes: obj.size }) : await confirm(a, p);
    if (isRefusal(c)) {
      // 传输中预留失效且空间已被别人占用：新建的对象撤销；覆盖的旧内容已无法
      // 恢复，只能保留并照实记账（见 README 的保证说明）。
      if (isCreate) {
        const cur = await a.bucket.head(key);
        if (cur && rawEtagOf(cur) === rawEtagOf(obj)) await a.bucket.delete(key);
        await syncKeys(a.bucket, a.db, [key], [held]);
        return { refusal: c };
      }
      console.error("[usage] 覆盖写入期间预留失效，保留新内容，账户可能超额：", key);
    }
  }
  await syncKeys(a.bucket, a.db, [key], held ? [held] : []);
  return { refusal: null, obj };
}

// ---------------------------------------------------------------------------
// 分片上传
// ---------------------------------------------------------------------------

export const mpId = (uploadId: string) => "mp:" + uploadId;

// 预留绑定"账户 + 目标 key"：别人、或用错 key 的请求不能续期/完成/释放它
// 归属检查是鉴权：没有登记（"unknown"）或查不到（"error"）都拒绝，不跟随配额的 fail-open。
// 没登记的上传无从知道是谁开的，放行就等于让别人接手它。
export async function uploadBinding(a: Acct, uploadId: string, key: string): Promise<"ok" | "elsewhere" | "unknown" | "error"> {
  try {
    const r: any = await a.db.prepare("SELECT owner, rkey FROM usage_reservations WHERE id = ?1").bind(mpId(uploadId)).first();
    if (!r) return "unknown";
    return r.rkey !== key || r.owner !== a.owner ? "elsewhere" : "ok";
  } catch (e) {
    console.error("[usage] 分片归属检查失败，拒绝请求：", e);
    return "error";
  }
}

export const isGoneUpload = (e: any) => /does not exist|NoSuchUpload|10024/i.test(String(e?.message || e));

// 把请求体限制在声明的长度上：多发或少发都让写入失败，不会存进超过预留的字节
export function capStream(body: any, length: number): any {
  if (length === 0 || !body) return new Uint8Array(0);
  return body.pipeThrough(new FixedLengthStream(length));
}

export async function reserveMultipart(a: Acct, uploadId: string, key: string, declared: number): Promise<Reserved | Refusal> {
  if (!a.ready) await syncKeys(a.bucket, a.db, [key]);
  return reserve(a, { id: mpId(uploadId), key, bytes: declared, declared, kind: "mp", ttl: MP_CREATE_TTL });
}

async function mpExpiredForGood(a: Acct, id: string): Promise<boolean> {
  const r: any = await a.db.prepare("SELECT created FROM usage_reservations WHERE id = ?1").bind(id).first();
  return !!r && r.created < nowSec() - MP_MAX_AGE;
}

const tooOld: Refusal = { ok: false, status: 507, body: { error: "分片上传超过最长期限，请重新上传", code: "quota_exceeded" } };

export const MAX_PART_BYTES = 5 * 1024 ** 3; // R2 单个分片上限

// 收到一片：原子地按"其它分片 + 这一片"重新申请（过期的也要重新通过检查），
// 申请成功才记下分片大小（只增不减）。
export async function addPart(a: Acct, uploadId: string, key: string, part: number, size: number): Promise<Reserved | Refusal> {
  const id = mpId(uploadId);
  try {
    if (!a.ready) await syncKeys(a.bucket, a.db, [key]);
    if (await mpExpiredForGood(a, id)) return tooOld;
    // bytes 只用于拒绝信息；判定用的合计在预留语句里现算，并行分片互相看得见
    const before: any = await a.db.prepare("SELECT COALESCE(SUM(size), 0) AS v FROM usage_parts WHERE id = ?1 AND part <> ?2").bind(id, part).first();
    const p: ReserveParams = { id, key, bytes: (before?.v || 0) + size, kind: "mp", ttl: MULTIPART_TTL, pending: { part, size } };
    const res = await a.db.batch([
      reserveStmt(a, p),
      // changes() = 上一条预留语句改动的行数：申请成功才记下
      a.db.prepare("INSERT INTO usage_parts (id, part, size) SELECT ?1, ?2, ?3 WHERE changes() > 0 ON CONFLICT(id, part) DO UPDATE SET size = MAX(size, ?3)").bind(id, part, size),
    ]);
    if (res[0].meta?.changes === 1) return { ok: true, id };
    return await explain(a, p);
  } catch (e) {
    return degraded(a, e, "分片配额预留");
  }
}

// R2 收下分片后记下它的 etag。写不进去只记日志：完成时查不到就拒绝。
const TAGS_PER_PART = 4;
export async function tagPart(a: Acct, uploadId: string, part: number, etag: string, size: number): Promise<void> {
  try {
    await a.db.batch([
      a.db.prepare("INSERT OR REPLACE INTO usage_part_tags (id, part, etag, size) VALUES (?1, ?2, ?3, ?4)").bind(mpId(uploadId), part, etag, size),
      // 被重传顶掉的旧 etag 没用了；多留几个是因为并发重传时记账顺序可能和 R2 不一致
      a.db.prepare(`DELETE FROM usage_part_tags WHERE id = ?1 AND part = ?2 AND rowid NOT IN
        (SELECT rowid FROM usage_part_tags WHERE id = ?1 AND part = ?2 ORDER BY rowid DESC LIMIT ?3)`).bind(mpId(uploadId), part, TAGS_PER_PART),
    ]);
  } catch (e) {
    console.error("[usage] 记录分片失败，该分片需要重传：", e);
  }
}

const unrecorded: Refusal = { ok: false, status: 409, body: { error: "有分片没有用量记录，无法核对大小，请重新上传", code: "parts_unrecorded" } };

// 完成前：每个要合并的分片都必须有 (分片号, etag) 记录，按记录的大小原子复查。
export async function checkComplete(a: Acct, uploadId: string, key: string, parts: { partNumber: number; etag: string }[]): Promise<Reserved | Refusal> {
  const id = mpId(uploadId);
  // 读不到分片记录就无法核对大小：不论 fail-open 与否都拒绝（分片还在，可以重试）
  let rows: any;
  try {
    rows = await a.db.prepare("SELECT part, etag, size FROM usage_part_tags WHERE id = ?1").bind(id).all();
  } catch (e) {
    console.error("[usage] 读取分片记录失败：", e);
    return { ok: false, status: 503, body: { error: "暂时无法核对分片大小，请稍后重试", code: "accounting_unavailable" } };
  }
  try {
    if (!a.ready) await syncKeys(a.bucket, a.db, [key]);
    if (await mpExpiredForGood(a, id)) return tooOld;
    const sizes = new Map<string, number>((rows.results || []).map((r: any) => [r.part + "\u0000" + r.etag, r.size]));
    const used: [number, number][] = [];
    for (const p of parts) {
      const size = sizes.get(p.partNumber + "\u0000" + p.etag);
      if (size === undefined) return unrecorded;
      used.push([p.partNumber, size]);
    }
    const total = used.reduce((n, [, size]) => n + size, 0);
    // 账本里的分片合计可能缺行（记账抖动），先补齐，预留按合计算
    await a.db
      .prepare(`INSERT INTO usage_parts (id, part, size) SELECT ?1, json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?2) WHERE 1
        ON CONFLICT(id, part) DO UPDATE SET size = MAX(size, excluded.size)`)
      .bind(id, JSON.stringify(used))
      .run();
    return reserve(a, { id, key, bytes: total, kind: "mp", ttl: MULTIPART_TTL, fromParts: true });
  } catch (e) {
    return degraded(a, e, "分片完成检查");
  }
}

// 中止分片上传；只有确认中止（或上传本来就不存在）才释放额度。
export async function abortAndRelease(a: Acct, uploadId: string, key: string): Promise<boolean> {
  const held = { id: mpId(uploadId), key };
  try {
    const mp = await a.bucket.resumeMultipartUpload(key, uploadId);
    await mp.abort();
  } catch (e: any) {
    if (!isGoneUpload(e)) {
      console.error("[usage] 中止分片上传失败，额度继续占用：", e);
      try {
        await a.db.prepare("UPDATE usage_reservations SET expires = ?3 WHERE id = ?1 AND rkey = ?2").bind(held.id, key, nowSec() + MULTIPART_TTL).run();
      } catch {}
      await syncKeys(a.bucket, a.db, [key]); // "中止失败"也可能是因为早已完成
      return false;
    }
  }
  await release(a, held);
  return true;
}

// ---------------------------------------------------------------------------
// 清理（每次都有上限）
// ---------------------------------------------------------------------------

export async function sweepMultipart(bucket: any, db: any, env: any, limit = 20, grace = 0): Promise<number> {
  await ensureUsageTables(db);
  const res = await db
    .prepare("SELECT id, rkey FROM usage_reservations WHERE kind = 'mp' AND expires <= ?1 LIMIT ?2")
    .bind(nowSec() - grace, limit)
    .all();
  const a: Acct = { db, bucket, owner: "", exempt: true, ready: true, cfg: quotaConfig(env) };
  let n = 0;
  for (const r of (res.results || []) as any[]) {
    if (await abortAndRelease(a, String(r.id).replace(/^mp:/, ""), r.rkey)) n++;
  }
  return n;
}

const stagingScanAt = new WeakMap<object, number>();

// 清点 held.key 本身以及它下面的对象（R2 现有的 + 账本里记着的），最多 limit 个 key。
// 没清完就把位置记下、登记保留，下个写请求接着做；清完才撤销登记。返回用掉的 key 数。
async function resyncTree(bucket: any, db: any, held: Held, limit: number): Promise<number> {
  const mark = "resync:" + held.id;
  const after = (await metaGet(db, mark)) || "";
  const prefix = held.key + "/";
  const list: any = await bucket.list({ prefix, startAfter: after || undefined, limit });
  const inR2: string[] = list.objects.map((o: any) => o.key);
  const res: any = await db.prepare("SELECT key FROM usage_objects WHERE key > ?1 AND key >= ?2 || '/' AND key < ?2 || '0' ORDER BY key LIMIT ?3")
    .bind(after, held.key, limit).all();
  const inLedger: string[] = (res.results || []).map((r: any) => r.key);
  // 两边各是一页：只处理到较早的页尾为止，页尾之后的留到下次
  const ends: string[] = [];
  if (list.truncated && inR2.length) ends.push(inR2[inR2.length - 1]);
  if (inLedger.length === limit) ends.push(inLedger[inLedger.length - 1]);
  const end = ends.sort(keyCmp)[0];
  const keys = [...new Set([...inR2, ...inLedger])].filter((k) => end === undefined || keyCmp(k, end) <= 0);
  if (!after) keys.push(held.key);
  if (end === undefined) {
    if (await syncKeys(bucket, db, keys, [held])) await db.prepare("DELETE FROM usage_meta WHERE k = ?1").bind(mark).run();
  } else if (await syncKeys(bucket, db, keys)) {
    await db.prepare("INSERT OR REPLACE INTO usage_meta (k, v) VALUES (?1, ?2)").bind(mark, end).run();
  }
  return keys.length;
}

async function maintenance(env: any, bucket: any, db: any, cfg: QuotaConfig): Promise<void> {
  try {
    await sweepMultipart(bucket, db, env, 3, SWEEP_GRACE);
    // 过期但还在宽限期内的分片上传：可能其实已经完成只是没记上账，先清点（不释放）
    const stale: any = await db.prepare("SELECT DISTINCT rkey FROM usage_reservations WHERE kind = 'mp' AND expires <= ?1 AND expires > ?2 LIMIT 3")
      .bind(nowSec(), nowSec() - SWEEP_GRACE).all();
    if (stale.results?.length) await syncKeys(bucket, db, stale.results.map((r: any) => r.rkey));
    // 崩溃的 COPY/MOVE：它的暂存预留没人续期，按预留登记的前缀清掉
    const dead: any = await db.prepare("SELECT id, rkey FROM usage_reservations WHERE kind = 'stage' AND expires <= ?1 LIMIT 2").bind(nowSec()).all();
    for (const r of (dead.results || []) as any[]) {
      const list: any = await bucket.list({ prefix: r.rkey, limit: 100 });
      const keys = list.objects.map((o: any) => o.key);
      if (keys.length) await bucket.delete(keys);
      await syncKeys(bucket, db, keys, list.truncated ? [] : [{ id: r.id, key: r.rkey }]);
    }
    // 中途死掉的写入 / COPY / MOVE：按登记的路径重新清点 R2，清点成功才撤销登记
    const lapsed: any = await db.prepare("SELECT id, rkey FROM usage_reservations WHERE kind IN ('put', 'move', 'journal') AND expires <= ?1 LIMIT 5").bind(nowSec()).all();
    let budget = cfg.resyncKeys; // 一个请求里所有清点合计的上限
    for (const r of (lapsed.results || []) as any[]) {
      if (budget <= 0) break;
      budget -= await resyncTree(bucket, db, { id: r.id, key: r.rkey }, budget);
    }
    // 没有登记的陈旧暂存对象（老版本遗留）：每个 isolate 最多 10 分钟查一次
    if ((stagingScanAt.get(db) || 0) < nowSec() - 600) {
      stagingScanAt.set(db, nowSec());
      const list: any = await bucket.list({ prefix: STAGING_PREFIX, limit: 50 });
      const cutoff = Date.now() - cfg.stagingMaxAge * 1000;
      const old = list.objects.filter((o: any) => new Date(o.uploaded).getTime() <= cutoff).map((o: any) => o.key);
      if (old.length) {
        await bucket.delete(old);
        await syncKeys(bucket, db, old);
      }
    }
  } catch (e) {
    console.error("[usage] 顺手清理失败：", e);
  }
}

// 写路径入口：返回记账上下文；没有 D1 绑定返回 null。
export async function accounting(env: any, bucket: any, user: { username: string; isAdmin?: boolean } | null): Promise<Acct | null> {
  const db = usageDb(env);
  if (!db || !user) return null;
  const cfg = quotaConfig(env);
  const ready = await ensureLedger(env, bucket, db);
  if (ready) await maintenance(env, bucket, db, cfg);
  return { db, bucket, owner: user.username, exempt: !!user.isAdmin && cfg.adminExempt, ready, cfg };
}

// ---------------------------------------------------------------------------
// 统计
// ---------------------------------------------------------------------------

export interface Counter { bytes: number; files: number }

export async function readCounters(db: any): Promise<{ owner: Map<string, Counter>; top: Map<string, Counter>; site: Counter }> {
  await ensureUsageTables(db);
  const res = await db.prepare("SELECT scope, k, bytes, files FROM usage_counters WHERE bytes <> 0 OR files <> 0").all();
  const out = { owner: new Map<string, Counter>(), top: new Map<string, Counter>(), site: { bytes: 0, files: 0 } as Counter };
  for (const r of (res.results || []) as any[]) {
    if (r.scope === "site") out.site = { bytes: r.bytes, files: r.files };
    else if (r.scope === "owner") out.owner.set(r.k, { bytes: r.bytes, files: r.files });
    else if (r.scope === "top") out.top.set(r.k, { bytes: r.bytes, files: r.files });
  }
  return out;
}

export async function readMeta(db: any): Promise<Record<string, string>> {
  await ensureUsageTables(db);
  const res = await db.prepare("SELECT k, v FROM usage_meta").all();
  const m: Record<string, string> = {};
  for (const r of (res.results || []) as any[]) m[r.k] = r.v;
  return m;
}

export async function pendingByOwner(db: any): Promise<Map<string, number>> {
  const res = await db
    .prepare(`SELECT g.owner AS owner, SUM(MAX(g.b - CASE g.c WHEN 'mp' THEN 0 ELSE COALESCE((SELECT o.bytes FROM usage_objects o WHERE o.key = g.rkey AND o.present = 1 AND o.owner = g.owner), 0) END, 0)) AS b
      FROM (SELECT owner, rkey, CASE kind WHEN 'mp' THEN 'mp' ELSE 'put' END AS c, SUM(MAX(bytes - credit_owner, 0)) AS b FROM usage_reservations WHERE expires > ?1 AND kind NOT IN ('stage', 'move') GROUP BY owner, rkey, c) g
      GROUP BY g.owner`)
    .bind(nowSec())
    .all();
  return new Map(((res.results || []) as any[]).map((r) => [r.owner, r.b as number]));
}

export async function quotaFor(a: { db: any; cfg: QuotaConfig }, owner: string): Promise<number | null> {
  const row: any = await a.db.prepare("SELECT bytes FROM usage_quotas WHERE owner = ?1").bind(owner).first();
  return row ? (row.bytes as number) : a.cfg.userDefault;
}

// ---------------------------------------------------------------------------
// 对账（分页：每次最多 SCAN_PAGES_PER_CALL 页，用 cursor 续扫）
// ---------------------------------------------------------------------------

export interface Drift { scope: string; k: string; counted: Counter; actual: Counter }

export interface ReconcileOutcome {
  scanned: number;
  complete: boolean;
  drift: Drift[];
  repaired: boolean;
  cursor?: string; // 没扫完时带回去继续
  staleStagingDeleted: number;
  internalOther: Counter; // 分享记录、密钥：不计入，只汇报
}

export async function reconcile(env: any, bucket: any, db: any, repair: boolean, resume?: string): Promise<ReconcileOutcome> {
  await ensureUsageTables(db);
  const out: ReconcileOutcome = { scanned: 0, complete: false, drift: [], repaired: false, staleStagingDeleted: 0, internalOther: { bytes: 0, files: 0 } };
  if (!(await ensureLedger(env, bucket, db))) return out; // 回填还没完，再调一次继续
  const cfg = quotaConfig(env);
  // 续扫位置 = { R2 cursor, 上一页最后一个 key }
  let pos: { c?: string; after: string } = { after: "" };
  if (resume) { try { pos = JSON.parse(resume); } catch {} }
  const bad: string[] = [];
  const diff = new Map<string, { scope: string; k: string; bytes: number; files: number }>();
  const bump = (scope: string, k: string, bytes: number, files: number) => {
    const d = diff.get(scope + "\u0000" + k) || { scope, k, bytes: 0, files: 0 };
    d.bytes += bytes; d.files += files; diff.set(scope + "\u0000" + k, d);
  };
  const note = (r: { o: string; t: string; b: number; f: number }, sign: 1 | -1) => {
    bump("owner", r.o, sign * r.b, sign * r.f);
    bump("top", r.t, sign * r.b, sign * r.f);
    bump("site", "", sign * r.b, sign * r.f);
  };
  const staleStaging: string[] = [];
  const cutoff = Date.now() - cfg.stagingMaxAge * 1000;
  for (let page = 0; page < SCAN_PAGES_PER_CALL && !out.complete; page++) {
    const list: any = await bucket.list({ cursor: pos.c, include: ["customMetadata"] });
    const objects = list.objects || [];
    out.scanned += objects.length;
    const done = !list.truncated;
    const last = objects.length ? objects[objects.length - 1].key : pos.after;
    // 账本里同一键区间的行（含 R2 里已经没有的）
    const q = done
      ? db.prepare("SELECT key, owner, top, bytes, files FROM usage_objects WHERE present = 1 AND key > ?1").bind(pos.after)
      : db.prepare("SELECT key, owner, top, bytes, files FROM usage_objects WHERE present = 1 AND key > ?1 AND key <= ?2").bind(pos.after, last);
    const ledger = new Map<string, any>(((await q.all()).results || []).map((r: any) => [r.key, r]));
    for (const o of objects) {
      if (!isCounted(o.key)) { out.internalOther.bytes += o.size; out.internalOther.files += 1; continue; }
      if (o.key.startsWith(STAGING_PREFIX) && new Date(o.uploaded).getTime() <= cutoff) staleStaging.push(o.key);
      const actual = rowOf(o.key, o);
      const have = ledger.get(o.key);
      ledger.delete(o.key);
      if (have && have.bytes === actual.b && have.files === actual.f && have.owner === actual.o) continue;
      if (have) note({ o: have.owner, t: have.top, b: have.bytes, f: have.files }, -1);
      note(actual, 1);
      bad.push(o.key);
    }
    for (const have of ledger.values()) {
      note({ o: have.owner, t: have.top, b: have.bytes, f: have.files }, -1);
      bad.push(have.key);
    }
    pos = { c: list.cursor, after: last };
    out.complete = done;
  }
  if (!out.complete) out.cursor = JSON.stringify(pos);

  const counters = await readCounters(db);
  for (const d of diff.values()) {
    if (!d.bytes && !d.files) continue;
    const c = d.scope === "site" ? counters.site : (d.scope === "owner" ? counters.owner : counters.top).get(d.k) || { bytes: 0, files: 0 };
    out.drift.push({ scope: d.scope, k: d.k, counted: c, actual: { bytes: c.bytes + d.bytes, files: c.files + d.files } });
  }

  if (repair) {
    if (staleStaging.length) {
      const removed = staleStaging.slice(0, 1000);
      await bucket.delete(removed);
      out.staleStagingDeleted = removed.length;
      bad.push(...removed);
    }
    const fixed = bad.length === 0 || (await syncKeys(bucket, db, bad));
    if (fixed && out.complete) {
      // 计数器整体由账本重建（一个事务），顺带治好任何历史偏差
      await db.batch([
        db.prepare("DELETE FROM usage_counters"),
        ...contrib(db, "present = 1", 1, []),
        db.prepare("INSERT OR REPLACE INTO usage_meta (k, v) VALUES ('last_reconcile', ?1)").bind(String(nowSec())),
        db.prepare("DELETE FROM usage_meta WHERE k = 'dirty'"),
      ]);
    }
    out.repaired = fixed && bad.length > 0;
  }
  return out;
}
