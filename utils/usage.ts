// 用量统计与配额（D1 计数器 + 预留 + 对账扫描）。设计说明见 README "存储用量与配额"。
//
// 模型（混合）：
//   - usage_counters：按 owner（账户）/ top（顶层目录）/ site（全站）三个维度的
//     字节数和文件数，每次写入、删除在 R2 操作完成后用一次 db.batch 增减。
//   - usage_reservations：写入前先"预留"字节（单条原子 INSERT…WHERE 同时检查
//     账户配额和全站上限，口径 = 计数器 + 所有未过期预留），R2 写入成功后换成
//     计数器增量，失败则释放。并行上传抢最后几个字节时只有放得下的那些预留成功；
//     崩溃/放弃的预留（含分片上传）到期自动失效，不会永久占用额度。
//   - 对账扫描（reconcile）：列一遍 R2 重算全部计数，和计数器比对，可一键修正；
//     也是已有对象的初始回填。R2 与 D1 之间没有事务，两步之间失败会产生漂移，
//     扫描就是兜底。
//
// 归属规则：每个新写入的对象在 customMetadata 里打 fd-owner=<用户名> 戳（最后一个
// 写入该路径的账户）。没有戳的旧文件归 owner ""（"未归属"）：计入全站和目录合计，
// 不占任何账户的配额。COPY 的副本归复制者；MOVE 保持原归属（改名不换主人）。
// 缩略图（_$flaredrive$/thumbnails/）计入创建者和全站；其余内部对象（分享记录、
// 签名密钥、DAV 暂存区）不计入计数器，只在对账时单独汇报。目录标记（_$folder$）
// 是 0 字节，不计。
//
// 故障策略：没有绑定 D1 → 不统计、不限额；D1 出错 → 默认 fail-open 并在日志里大声
// 报（与登录限流一致，且 D1 同时是账号库）；QUOTA_FAIL_CLOSED=true 时改为 503。

import { INTERNAL_PREFIX, FOLDER_MARKER, isInternalPath, isThumbnailKey } from "./auth";

export const OWNER_META = "fd-owner";
export const FREE_TIER_BYTES = 10_000_000_000; // R2 免费额度 10 GB-月（十进制）
export const DEFAULT_SITE_QUOTA = 9_000_000_000; // 默认全站上限：留 1 GB 余量
export const SINGLE_TTL = 30 * 60; // 单次写入的预留有效期（秒）
export const MULTIPART_TTL = 24 * 3600; // 分片上传的预留有效期（每传一片续期）
export const STAGING_MAX_AGE = 24 * 3600; // 对账时清理超过此时长的 DAV 暂存对象
const SCAN_MAX_PAGES = 20; // 与目录列表/DAV 的 2 万对象上限一致

const DDL = [
  `CREATE TABLE IF NOT EXISTS usage_counters (
    scope TEXT NOT NULL,           -- 'owner' | 'top' | 'site'
    k     TEXT NOT NULL,           -- 用户名 / 顶层目录名 / ''
    bytes INTEGER NOT NULL DEFAULT 0,
    files INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (scope, k)
  )`,
  `CREATE TABLE IF NOT EXISTS usage_reservations (
    id           TEXT PRIMARY KEY,
    owner        TEXT NOT NULL,
    rkey         TEXT NOT NULL,
    kind         TEXT NOT NULL,    -- 'put' | 'mp'
    bytes        INTEGER NOT NULL, -- 已预留（毛）字节
    credit_owner INTEGER NOT NULL DEFAULT 0, -- 覆盖时归还给账户的旧文件大小
    credit_site  INTEGER NOT NULL DEFAULT 0,
    received     INTEGER NOT NULL DEFAULT 0, -- 分片：已收到的字节
    expires      INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_usage_res_owner ON usage_reservations (owner, expires)`,
  `CREATE TABLE IF NOT EXISTS usage_quotas (
    owner TEXT PRIMARY KEY,
    bytes INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS usage_meta (
    k TEXT PRIMARY KEY,
    v TEXT NOT NULL
  )`,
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

export interface QuotaConfig {
  site: number | null; // null = 不限
  userDefault: number | null;
  adminExempt: boolean;
  failClosed: boolean;
}

export function quotaConfig(env: any): QuotaConfig {
  const site = parseSize(env?.QUOTA_SITE_BYTES);
  const user = parseSize(env?.QUOTA_USER_BYTES);
  return {
    site: site === undefined ? DEFAULT_SITE_QUOTA : site,
    userDefault: user === undefined ? null : user,
    adminExempt: String(env?.QUOTA_ADMIN_EXEMPT ?? "true").toLowerCase() !== "false",
    failClosed: String(env?.QUOTA_FAIL_CLOSED ?? "").toLowerCase() === "true",
  };
}

// ---------------------------------------------------------------------------
// 对象分类 / 归属
// ---------------------------------------------------------------------------

export interface Entry {
  key: string;
  size: number;
  owner: string;
}

export function entryOf(obj: any): Entry {
  const o = obj?.customMetadata?.[OWNER_META];
  return { key: obj.key, size: Number(obj.size) || 0, owner: typeof o === "string" ? o : "" };
}

// 计数器统计的对象：用户文件 + 缩略图；不含目录标记和其它内部对象
export function isTracked(key: string): boolean {
  if (isInternalPath(key)) return isThumbnailKey(key);
  return key.split("/").pop() !== FOLDER_MARKER;
}

export function topOf(key: string): string {
  if (isInternalPath(key)) return INTERNAL_PREFIX.slice(0, -1);
  const i = key.indexOf("/");
  return i < 0 ? "" : key.slice(0, i);
}

export function withOwner(meta: Record<string, string> | undefined, owner: string): Record<string, string> {
  return { ...(meta || {}), [OWNER_META]: owner };
}

// 对外隐藏 fd-owner（目录列表会把 customMetadata 原样给读者，不能泄露账户名）
export function publicMeta(meta: any): any {
  if (!meta || typeof meta !== "object" || !(OWNER_META in meta)) return meta;
  const { [OWNER_META]: _omit, ...rest } = meta;
  return rest;
}

// ---------------------------------------------------------------------------
// 计数器增量
// ---------------------------------------------------------------------------

export class Deltas {
  private m = new Map<string, { scope: string; k: string; bytes: number; files: number }>();
  private bump(scope: string, k: string, bytes: number, files: number) {
    const id = scope + "\u0000" + k;
    const cur = this.m.get(id) || { scope, k, bytes: 0, files: 0 };
    cur.bytes += bytes;
    cur.files += files;
    this.m.set(id, cur);
  }
  add(e: Entry, sign: 1 | -1 = 1): this {
    if (!isTracked(e.key)) return this;
    this.bump("owner", e.owner, sign * e.size, sign);
    this.bump("top", topOf(e.key), sign * e.size, sign);
    this.bump("site", "", sign * e.size, sign);
    return this;
  }
  sub(e: Entry): this {
    return this.add(e, -1);
  }
  get size() {
    return this.m.size;
  }
  statements(db: any): any[] {
    return [...this.m.values()]
      .filter((d) => d.bytes !== 0 || d.files !== 0)
      .map((d) =>
        db
          .prepare(
            `INSERT INTO usage_counters (scope, k, bytes, files) VALUES (?1, ?2, MAX(?3, 0), MAX(?4, 0))
             ON CONFLICT(scope, k) DO UPDATE SET bytes = MAX(bytes + ?3, 0), files = MAX(files + ?4, 0)`
          )
          .bind(d.scope, d.k, d.bytes, d.files)
      );
  }
}

const EPOCH_SQL = `INSERT INTO usage_meta (k, v) VALUES ('epoch', '1')
  ON CONFLICT(k) DO UPDATE SET v = CAST(CAST(v AS INTEGER) + 1 AS TEXT)`;

// ---------------------------------------------------------------------------
// 上下文 / 预留
// ---------------------------------------------------------------------------

export interface Acct {
  env: any;
  db: any;
  owner: string;
  exempt: boolean; // 账户配额豁免（管理员）
  cfg: QuotaConfig;
}

// 没有 D1 绑定时返回 null（不统计、不限额）
export function acctFor(env: any, user: { username: string; isAdmin?: boolean } | null): Acct | null {
  const db = usageDb(env);
  if (!db || !user) return null;
  const cfg = quotaConfig(env);
  return { env, db, owner: user.username, exempt: !!user.isAdmin && cfg.adminExempt, cfg };
}

export interface Refusal {
  ok: false;
  status: 507 | 503;
  body: { error: string; code: "quota_exceeded" | "accounting_unavailable"; scope?: "user" | "site"; used?: number; limit?: number; needed?: number };
}
export type Reserved = { ok: true; id: string | null };
// 类型守卫：tsconfig 没开 strict，字面量判别联合不会自动收窄，用显式守卫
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

// 限额表达式（NULL = 不限）：账户配额 = 豁免? NULL : 个别设置 ?? 默认值
const OWNER_LIMIT = `(CASE WHEN ?10 = 1 THEN NULL ELSE COALESCE((SELECT bytes FROM usage_quotas WHERE owner = ?2), ?11) END)`;
const OWNER_USED = `(COALESCE((SELECT bytes FROM usage_counters WHERE scope = 'owner' AND k = ?2), 0)
  + COALESCE((SELECT SUM(MAX(r.bytes - r.credit_owner, 0)) FROM usage_reservations r WHERE r.owner = ?2 AND r.expires > ?9), 0))`;
const SITE_USED = `(COALESCE((SELECT bytes FROM usage_counters WHERE scope = 'site' AND k = ''), 0)
  + COALESCE((SELECT SUM(MAX(r.bytes - r.credit_site, 0)) FROM usage_reservations r WHERE r.expires > ?9), 0))`;

// 新建预留：一条语句同时检查账户配额和全站上限。净增量为 0（含缩小/等大覆盖）
// 的写入永远放行——超额的账户仍然可以缩小或替换自己的文件。
const INSERT_SQL = `INSERT INTO usage_reservations (id, owner, rkey, kind, bytes, credit_owner, credit_site, received, expires)
  SELECT ?1, ?2, ?3, ?13, ?4, ?5, ?6, ?7, ?8
  WHERE (MAX(?4 - ?5, 0) = 0 OR ${OWNER_LIMIT} IS NULL OR ${OWNER_USED} + MAX(?4 - ?5, 0) <= ${OWNER_LIMIT})
    AND (MAX(?4 - ?6, 0) = 0 OR ?12 IS NULL OR ${SITE_USED} + MAX(?4 - ?6, 0) <= ?12)`;

export async function reserve(
  a: Acct,
  p: { id?: string; key: string; bytes: number; creditOwner?: number; creditSite?: number; kind?: "put" | "mp"; ttl?: number; received?: number }
): Promise<Reserved | Refusal> {
  const id = p.id || crypto.randomUUID();
  const bytes = Math.max(0, Math.floor(p.bytes));
  const creditOwner = p.creditOwner || 0;
  const creditSite = p.creditSite || 0;
  const now = nowSec();
  try {
    await ensureUsageTables(a.db);
    const res = await a.db
      .prepare(INSERT_SQL)
      .bind(id, a.owner, p.key, bytes, creditOwner, creditSite, p.received || 0, now + (p.ttl || SINGLE_TTL), now, a.exempt ? 1 : 0, a.cfg.userDefault, a.cfg.site, p.kind || "put")
      .run();
    if (res.meta && res.meta.changes === 1) return { ok: true, id };
    return await explainRefusal(a, Math.max(bytes - creditOwner, 0), Math.max(bytes - creditSite, 0));
  } catch (e) {
    return degraded(a, e, "预留配额");
  }
}

// 仅用于生成拒绝信息（非原子的诊断查询，不影响判定结果）
async function explainRefusal(a: Acct, needOwner: number, needSite: number): Promise<Refusal> {
  const now = nowSec();
  const one = async (sql: string, ...args: any[]) => ((await a.db.prepare(sql).bind(...args).first()) as any)?.v ?? 0;
  const ownerUsed =
    (await one("SELECT bytes AS v FROM usage_counters WHERE scope = 'owner' AND k = ?1", a.owner)) +
    (await one("SELECT COALESCE(SUM(MAX(bytes - credit_owner, 0)), 0) AS v FROM usage_reservations WHERE owner = ?1 AND expires > ?2", a.owner, now));
  const siteUsed =
    (await one("SELECT bytes AS v FROM usage_counters WHERE scope = 'site' AND k = ''")) +
    (await one("SELECT COALESCE(SUM(MAX(bytes - credit_site, 0)), 0) AS v FROM usage_reservations WHERE expires > ?1", now));
  const ownerLimit = a.exempt ? null : await quotaFor(a, a.owner);
  if (needOwner > 0 && ownerLimit !== null && ownerUsed + needOwner > ownerLimit) {
    return {
      ok: false,
      status: 507,
      body: {
        error: `存储配额不足：账户已用 ${fmt(ownerUsed)} / 配额 ${fmt(ownerLimit)}，本次需要 ${fmt(needOwner)}`,
        code: "quota_exceeded", scope: "user", used: ownerUsed, limit: ownerLimit, needed: needOwner,
      },
    };
  }
  return {
    ok: false,
    status: 507,
    body: {
      error: `全站存储已达上限：已用 ${fmt(siteUsed)} / 上限 ${fmt(a.cfg.site ?? 0)}，本次需要 ${fmt(needSite)}`,
      code: "quota_exceeded", scope: "site", used: siteUsed, limit: a.cfg.site ?? 0, needed: needSite,
    },
  };
}

// 分片上传：又收到一片 partBytes 字节。超出已预留部分时按增量再预留（同样原子检查）。
// 返回 ok:false 表示额度不够（调用方应中止上传）；预留不存在（过期被清）时重建。
export async function growReservation(a: Acct, id: string, key: string, partBytes: number): Promise<Reserved | Refusal> {
  const now = nowSec();
  try {
    await ensureUsageTables(a.db);
    const NEW_O = `MAX(received + ?2 - credit_owner, 0)`;
    const OLD_O = `MAX(bytes - credit_owner, 0)`;
    const NEW_S = `MAX(received + ?2 - credit_site, 0)`;
    const OLD_S = `MAX(bytes - credit_site, 0)`;
    const sql = `UPDATE usage_reservations SET received = received + ?2, bytes = MAX(bytes, received + ?2), expires = ?3
      WHERE id = ?1 AND owner = ?4 AND (
        received + ?2 <= bytes
        OR (
          (${NEW_O} - ${OLD_O} <= 0 OR (CASE WHEN ?6 = 1 THEN NULL ELSE COALESCE((SELECT bytes FROM usage_quotas WHERE owner = ?4), ?7) END) IS NULL
            OR (COALESCE((SELECT bytes FROM usage_counters WHERE scope = 'owner' AND k = ?4), 0)
                + COALESCE((SELECT SUM(MAX(r.bytes - r.credit_owner, 0)) FROM usage_reservations r WHERE r.owner = ?4 AND r.expires > ?5), 0)
                + (${NEW_O} - ${OLD_O})) <= (CASE WHEN ?6 = 1 THEN NULL ELSE COALESCE((SELECT bytes FROM usage_quotas WHERE owner = ?4), ?7) END))
          AND (${NEW_S} - ${OLD_S} <= 0 OR ?8 IS NULL
            OR (COALESCE((SELECT bytes FROM usage_counters WHERE scope = 'site' AND k = ''), 0)
                + COALESCE((SELECT SUM(MAX(r.bytes - r.credit_site, 0)) FROM usage_reservations r WHERE r.expires > ?5), 0)
                + (${NEW_S} - ${OLD_S})) <= ?8)
        )
      )`;
    const res = await a.db.prepare(sql).bind(id, partBytes, now + MULTIPART_TTL, a.owner, now, a.exempt ? 1 : 0, a.cfg.userDefault, a.cfg.site).run();
    if (res.meta && res.meta.changes === 1) return { ok: true, id };
    const exists = await a.db.prepare("SELECT 1 AS x FROM usage_reservations WHERE id = ?1 AND owner = ?2").bind(id, a.owner).first();
    if (!exists) {
      // 预留已过期并被清理：按本片大小重建（此前的分片已在上一次预留里记过）
      return await reserve(a, { id, key, bytes: partBytes, kind: "mp", ttl: MULTIPART_TTL, received: partBytes });
    }
    return await explainRefusal(a, partBytes, partBytes);
  } catch (e) {
    return degraded(a, e, "分片配额预留");
  }
}

export async function release(a: Acct, id: string | null): Promise<void> {
  if (!id) return;
  try {
    await a.db.prepare("DELETE FROM usage_reservations WHERE id = ?1").bind(id).run();
  } catch (e) {
    console.error("[usage] 释放预留失败（到期后自动失效）：", e);
  }
}

// R2 操作成功后：删预留 + 应用计数器增量（一个事务）。失败只记日志——计数器会漂移，
// 对账扫描负责修正。
export async function commit(a: Acct, id: string | null, deltas: Deltas): Promise<void> {
  try {
    await ensureUsageTables(a.db);
    const stmts: any[] = [];
    if (id) stmts.push(a.db.prepare("DELETE FROM usage_reservations WHERE id = ?1").bind(id));
    stmts.push(...deltas.statements(a.db));
    stmts.push(a.db.prepare(EPOCH_SQL));
    await a.db.batch(stmts);
  } catch (e) {
    console.error("[usage] 更新计数器失败（计数器可能漂移，运行对账扫描修正）：", e);
    try { await a.db.prepare("INSERT OR REPLACE INTO usage_meta (k, v) VALUES ('dirty', ?1)").bind(String(nowSec())).run(); } catch {}
  }
}

// 标记"计数器可能不准"（半途失败的 COPY/MOVE 等）
export async function markDirty(a: Acct): Promise<void> {
  try {
    await a.db.prepare("INSERT OR REPLACE INTO usage_meta (k, v) VALUES ('dirty', ?1)").bind(String(nowSec())).run();
  } catch {}
}

// ---------------------------------------------------------------------------
// 单对象写入的便捷封装（UI PUT、DAV PUT、离线下载、缩略图）
// ---------------------------------------------------------------------------

export interface Ticket {
  id: string | null;
  old: Entry | null;
}

// 写入前：预留（覆盖时扣掉旧文件）。old 为调用方已经 head 过的旧对象（null = 不存在）。
export async function beginWrite(a: Acct, key: string, newSize: number, old: any | null): Promise<(Ticket & { ok: true }) | Refusal> {
  const oldEntry = old ? entryOf(old) : null;
  if (!isTracked(key)) return { ok: true, id: null, old: oldEntry };
  const r = await reserve(a, {
    key,
    bytes: newSize,
    creditOwner: oldEntry && oldEntry.owner === a.owner ? oldEntry.size : 0,
    creditSite: oldEntry ? oldEntry.size : 0,
  });
  if (isRefusal(r)) return r;
  return { ok: true, id: (r as Reserved).id, old: oldEntry };
}

// 写入成功后
export async function finishWrite(a: Acct, t: Ticket, key: string, newSize: number): Promise<void> {
  const d = new Deltas();
  if (t.old) d.sub(t.old);
  d.add({ key, size: newSize, owner: a.owner });
  await commit(a, t.id, d);
}

export function refusalResponse(r: Refusal, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(r.body), {
    status: r.status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra },
  });
}

// 删除成功后（已知被删对象的 size/owner）
export async function recordDeletes(a: Acct, entries: Entry[]): Promise<void> {
  const d = new Deltas();
  for (const e of entries) d.sub(e);
  if (d.size) await commit(a, null, d);
}

// ---------------------------------------------------------------------------
// 统计
// ---------------------------------------------------------------------------

export interface Counter { bytes: number; files: number }

export async function readCounters(db: any): Promise<{ owner: Map<string, Counter>; top: Map<string, Counter>; site: Counter }> {
  await ensureUsageTables(db);
  const res = await db.prepare("SELECT scope, k, bytes, files FROM usage_counters").all();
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
    .prepare("SELECT owner, SUM(MAX(bytes - credit_owner, 0)) AS b FROM usage_reservations WHERE expires > ?1 GROUP BY owner")
    .bind(nowSec())
    .all();
  return new Map(((res.results || []) as any[]).map((r) => [r.owner, r.b as number]));
}

export async function quotaFor(a: { db: any; cfg: QuotaConfig }, owner: string): Promise<number | null> {
  const row: any = await a.db.prepare("SELECT bytes FROM usage_quotas WHERE owner = ?1").bind(owner).first();
  return row ? (row.bytes as number) : a.cfg.userDefault;
}

// ---------------------------------------------------------------------------
// 对账扫描 / 回填
// ---------------------------------------------------------------------------

export interface ScanResult {
  complete: boolean;
  objects: number;
  owner: Map<string, Counter>;
  top: Map<string, Counter>;
  site: Counter;
  internalOther: Counter; // 分享记录、密钥、暂存区等：不进计数器，只汇报
  staleStaging: string[];
}

export async function scanBucket(bucket: any): Promise<ScanResult> {
  const r: ScanResult = {
    complete: false, objects: 0, owner: new Map(), top: new Map(), site: { bytes: 0, files: 0 },
    internalOther: { bytes: 0, files: 0 }, staleStaging: [],
  };
  const add = (m: Map<string, Counter>, k: string, size: number) => {
    const c = m.get(k) || { bytes: 0, files: 0 };
    c.bytes += size; c.files += 1; m.set(k, c);
  };
  let cursor: string | undefined;
  const cutoff = Date.now() - STAGING_MAX_AGE * 1000;
  for (let page = 0; page < SCAN_MAX_PAGES; page++) {
    const list: any = await bucket.list({ cursor, include: ["customMetadata"] });
    for (const o of list.objects || []) {
      r.objects++;
      if (!isTracked(o.key)) {
        if (isInternalPath(o.key)) {
          r.internalOther.bytes += o.size; r.internalOther.files += 1;
          if (o.key.startsWith(INTERNAL_PREFIX + "staging/") && new Date(o.uploaded).getTime() < cutoff) r.staleStaging.push(o.key);
        }
        continue;
      }
      const e = entryOf(o);
      add(r.owner, e.owner, e.size);
      add(r.top, topOf(e.key), e.size);
      r.site.bytes += e.size; r.site.files += 1;
    }
    if (!list.truncated) { r.complete = true; break; }
    cursor = list.cursor;
  }
  return r;
}

export interface Drift { scope: string; k: string; counted: Counter; actual: Counter }

export function diffCounters(cur: { owner: Map<string, Counter>; top: Map<string, Counter>; site: Counter }, scan: ScanResult): Drift[] {
  const out: Drift[] = [];
  const cmp = (scope: string, a: Map<string, Counter>, b: Map<string, Counter>) => {
    for (const k of new Set([...a.keys(), ...b.keys()])) {
      const x = a.get(k) || { bytes: 0, files: 0 };
      const y = b.get(k) || { bytes: 0, files: 0 };
      if (x.bytes !== y.bytes || x.files !== y.files) out.push({ scope, k, counted: x, actual: y });
    }
  };
  cmp("owner", cur.owner, scan.owner);
  cmp("top", cur.top, scan.top);
  if (cur.site.bytes !== scan.site.bytes || cur.site.files !== scan.site.files) out.push({ scope: "site", k: "", counted: cur.site, actual: scan.site });
  return out;
}

export interface ReconcileOutcome {
  scanned: number;
  complete: boolean;
  drift: Drift[];
  repaired: boolean;
  stale?: boolean; // 扫描期间有写入，没有应用修正（重试即可）
  staleStagingDeleted: number;
  internalOther: Counter;
}

// repair=true 且扫描完整时用扫描结果替换全部计数器。替换语句都带 epoch 门闩：
// 扫描期间若有写入提交（epoch 变了），整个替换不生效，返回 stale。
export async function reconcile(bucket: any, db: any, repair: boolean): Promise<ReconcileOutcome> {
  await ensureUsageTables(db);
  const before = await readMeta(db);
  const epoch0 = before.epoch || "0";
  const scan = await scanBucket(bucket);
  const cur = await readCounters(db);
  const drift = diffCounters(cur, scan);
  const out: ReconcileOutcome = { scanned: scan.objects, complete: scan.complete, drift, repaired: false, staleStagingDeleted: 0, internalOther: scan.internalOther };

  if (scan.complete && scan.staleStaging.length) {
    try {
      for (let i = 0; i < scan.staleStaging.length; i += 1000) await bucket.delete(scan.staleStaging.slice(i, i + 1000));
      out.staleStagingDeleted = scan.staleStaging.length;
    } catch (e) { console.error("[usage] 清理过期暂存对象失败：", e); }
  }

  const needInit = before.initialized !== "1";
  if (repair && scan.complete && (drift.length > 0 || needInit)) {
    const gate = `(SELECT COALESCE((SELECT v FROM usage_meta WHERE k = 'epoch'), '0')) = ?1`;
    const stmts: any[] = [db.prepare(`DELETE FROM usage_counters WHERE ${gate}`).bind(epoch0)];
    const ins = (scope: string, k: string, c: Counter) =>
      db.prepare(`INSERT INTO usage_counters (scope, k, bytes, files) SELECT ?2, ?3, ?4, ?5 WHERE ${gate}`).bind(epoch0, scope, k, c.bytes, c.files);
    for (const [k, c] of scan.owner) stmts.push(ins("owner", k, c));
    for (const [k, c] of scan.top) stmts.push(ins("top", k, c));
    stmts.push(ins("site", "", scan.site));
    stmts.push(db.prepare(`INSERT INTO usage_meta (k, v) SELECT 'initialized', '1' WHERE ${gate} ON CONFLICT(k) DO UPDATE SET v = '1'`).bind(epoch0));
    stmts.push(db.prepare(`INSERT INTO usage_meta (k, v) SELECT 'last_reconcile', ?2 WHERE ${gate} ON CONFLICT(k) DO UPDATE SET v = ?2`).bind(epoch0, String(nowSec())));
    stmts.push(db.prepare(`DELETE FROM usage_meta WHERE k = 'dirty' AND ${gate}`).bind(epoch0));
    await db.batch(stmts);
    const after = await readMeta(db);
    out.repaired = after.epoch === before.epoch && after.initialized === "1";
    out.stale = !out.repaired;
  }
  return out;
}

// 首次使用（计数器从未初始化）时回填一次。只有抢到租约的请求去扫描，其它请求
// 不等待（这些请求的写入暂不计入，下次对账修正）。返回计数器当前是否可用。
export async function ensureInitialized(bucket: any, db: any): Promise<boolean> {
  try {
    await ensureUsageTables(db);
    const meta = await readMeta(db);
    if (meta.initialized === "1") return true;
    const now = nowSec();
    const lease = await db
      .prepare(`INSERT INTO usage_meta (k, v) VALUES ('backfill_lease', ?1)
        ON CONFLICT(k) DO UPDATE SET v = ?1 WHERE CAST(v AS INTEGER) < ?1 - 120`)
      .bind(String(now))
      .run();
    if (!lease.meta || lease.meta.changes !== 1) return false;
    const out = await reconcile(bucket, db, true);
    if (!out.complete) {
      console.error(`[usage] 回填未完成：对象超过 ${SCAN_MAX_PAGES * 1000} 个，计数器未初始化，配额暂不生效（fail-open）`);
      return false;
    }
    return out.repaired || (await readMeta(db)).initialized === "1";
  } catch (e) {
    console.error("[usage] 回填失败：", e);
    return false;
  }
}

// 清理过期的分片上传预留：中止 R2 上的未完成分片（R2 对未完成分片的存储照常计费）
export async function sweepMultipart(bucket: any, db: any, limit = 20): Promise<number> {
  await ensureUsageTables(db);
  const res = await db
    .prepare("SELECT id, rkey FROM usage_reservations WHERE kind = 'mp' AND expires <= ?1 LIMIT ?2")
    .bind(nowSec(), limit)
    .all();
  let n = 0;
  for (const r of (res.results || []) as any[]) {
    try {
      const uploadId = String(r.id).replace(/^mp:/, "");
      const mp = await bucket.resumeMultipartUpload(r.rkey, uploadId);
      await mp.abort();
    } catch {
      // 已经完成/已被中止：忽略
    }
    await db.prepare("DELETE FROM usage_reservations WHERE id = ?1").bind(r.id).run();
    n++;
  }
  await db.prepare("DELETE FROM usage_reservations WHERE kind = 'put' AND expires <= ?1").bind(nowSec() - 3600).run();
  return n;
}

// 写路径入口：返回可用的记账上下文；没有 D1 绑定返回 null。
// 计数器未初始化时先回填一次（抢不到租约的请求继续写，只是这次写入暂不计入）。
const initialized = new WeakSet<object>();
export async function accounting(env: any, bucket: any, user: { username: string; isAdmin?: boolean } | null): Promise<Acct | null> {
  const a = acctFor(env, user);
  if (!a) return null;
  if (!initialized.has(a.db)) {
    if (await ensureInitialized(bucket, a.db)) initialized.add(a.db);
  }
  return a;
}
