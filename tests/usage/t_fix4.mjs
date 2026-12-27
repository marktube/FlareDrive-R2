// Regression tests for the fourth re-review. usage: node t_fix4.mjs ./new.mjs
import { boot, check as rawCheck, summary, MB } from "./lib.mjs";
const bundle = process.argv[2];
let G = "";
const check = (n, c, d) => rawCheck(`[${G}] ${n}`, !!c, d);
const Q = (user, site = 100 * MB, extra = {}) => ({ QUOTA_USER_BYTES: String(user), QUOTA_SITE_BYTES: String(site), ...extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);
async function group(name, env, fn) {
  G = name; let t;
  try { t = await boot(bundle, env); await fn(t); }
  catch (e) { check("group completed", false, String(e?.message || e).slice(0, 200)); }
  finally { try { await t?.dispose(); } catch {} }
}
const hook = (h) => ({ "x-test-hook": h });
const site = async (t) => (await t.counters()).site.bytes;
const inR2 = async (t) => (await t.bucket.list()).objects.reduce((n, o) => n + o.size, 0);
const meta = async (t, k) => (await t.db.prepare("SELECT v FROM usage_meta WHERE k = ?1").bind(k).first())?.v ?? null;
const rows = async (t, sql) => (await t.db.prepare(sql).first()).n;
const seed = async (t, n, prefix = "docs/o") => { for (let i = 0; i < n; i++) await t.bucket.put(`${prefix}${i}`, new Uint8Array(1000), { customMetadata: { "fd-owner": "alice" } }); };
const drive = (t, h = {}) => t.f("/api/usage", { headers: h }, "root"); // an admin view advances the backfill
const tables = async (t) => t.db.prepare("CREATE TABLE IF NOT EXISTS usage_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)").run();

await group("E1 a holder that lost its lease writes nothing", Q(8 * MB, 100 * MB, { QUOTA_BACKFILL_PAGE_SIZE: "2", QUOTA_BACKFILL_PAGES: "3" }), async (t) => {
  await seed(t, 10); await tables(t);
  const slow = drive(t, hook("listdelay=1500"));
  await sleep(600);
  const theirs = `${now()}:someone-else`;
  await t.db.prepare("UPDATE usage_meta SET v = ?1 WHERE k = 'backfill_lease'").bind(theirs).run();
  await slow;
  check("the new holder's lease is not deleted", (await meta(t, "backfill_lease")) === theirs, String(await meta(t, "backfill_lease")));
  check("the cursor is not moved", (await meta(t, "backfill_cursor")) === null, String(await meta(t, "backfill_cursor")));
  check("no rows are written", (await rows(t, "SELECT COUNT(*) AS n FROM usage_objects")) === 0);
  await drive(t);
  check("a third request does not start a parallel backfill", (await rows(t, "SELECT COUNT(*) AS n FROM usage_objects")) === 0);
});
await group("E1 stale page after another backfill finished", Q(8 * MB), async (t) => {
  await seed(t, 5); await tables(t);
  const slow = drive(t, hook("listdelay=2500"));
  await sleep(600);
  await t.db.prepare("UPDATE usage_meta SET v = '0:expired' WHERE k = 'backfill_lease'").run(); // looks abandoned
  await drive(t);
  check("second request completes the backfill", (await meta(t, "ledger_ready")) === "1");
  await t.del("docs/o0");
  await slow;
  check("the deleted object is not counted again", (await site(t)) === (await inR2(t)), `${await site(t)} vs ${await inR2(t)}`);
});

await group("F1 lapsed COPY reservation is rechecked before commit", Q(12 * MB), async (t) => {
  await t.put("docs/src/a", 3 * MB); await t.put("docs/src/b", 3 * MB);
  const p = t.dav("COPY", "docs/src/", { headers: { Destination: "http://t.test/dav/docs/dst/", ...hook("putdelay=1200") } });
  await sleep(600);
  await t.db.prepare("UPDATE usage_reservations SET expires = 0 WHERE kind <> 'stage'").run();
  check("the space is granted to someone else", (await t.put("docs/other", 5 * MB)).status === 200);
  const r = await p;
  check("COPY is refused", r.status === 507, String(r.status));
  check("R2 within quota", (await inR2(t)) <= 12 * MB, String(await inR2(t)));
});
await group("F2 reviving an expired upload respects the pending cap", Q(100 * MB, 500 * MB, { QUOTA_MAX_PENDING_UPLOADS: "2" }), async (t) => {
  const make = async (k) => (await (await t.f(`/api/write/items/${k}?uploads`, { method: "POST" })).json()).uploadId;
  const part = (k, id) => t.f(`/api/write/items/${k}?uploadId=${id}&partNumber=1`, { method: "PUT", body: t.buf(10), headers: { "Content-Length": "10" } });
  const a = await make("docs/a");
  await t.db.prepare("UPDATE usage_reservations SET expires = ?1").bind(now() - 10).run();
  await make("docs/b"); await make("docs/c");
  const r = await part("docs/a", a);
  check("a third live upload is refused (429)", r.status === 429, String(r.status));
});
await group("F3 superseded part records are pruned", Q(100 * MB), async (t) => {
  const id = (await (await t.f(`/api/write/items/docs/a?uploads`, { method: "POST" })).json()).uploadId;
  let etag;
  for (let i = 0; i < 12; i++) etag = (await t.f(`/api/write/items/docs/a?uploadId=${id}&partNumber=1`, { method: "PUT", body: t.buf(10 + i), headers: { "Content-Length": String(10 + i) } })).headers.get("etag");
  const n = await rows(t, "SELECT COUNT(*) AS n FROM usage_part_tags");
  check("at most 4 records for one part", n <= 4, String(n));
  const r = await t.f(`/api/write/items/docs/a?uploadId=${id}`, { method: "POST", body: JSON.stringify({ parts: [{ partNumber: 1, etag }] }) });
  check("the latest part still completes", r.status === 200 && (await site(t)) === 21, `${r.status} ${await site(t)}`);
});
await group("F4 rollback leaves a newer file alone", Q(100 * MB), async (t) => {
  await t.put("docs/src/a", 100); await t.put("docs/src/b", 100);
  const p = t.dav("COPY", "docs/src/", { headers: { Destination: "http://t.test/dav/docs/dst/", ...hook("latefail=docs/dst/b") } });
  await sleep(700);
  check("another writer replaces the committed file", (await t.put("docs/dst/a", 555)).status === 200);
  await p;
  check("the newer file survives the rollback", (await t.bucket.head("docs/dst/a"))?.size === 555, String((await t.bucket.head("docs/dst/a"))?.size));
  check("counters match", (await site(t)) === (await inR2(t)));
});
await group("F5 recount of a dead request is bounded per write", Q(100 * MB, 500 * MB, { QUOTA_RESYNC_KEYS: "10" }), async (t) => {
  await t.put("docs/seed", 1);
  await seed(t, 30, "docs/big/f");
  await t.db.prepare("INSERT INTO usage_reservations (id, owner, rkey, kind, bytes, created, expires) VALUES ('j', 'alice', 'docs/big', 'journal', 0, 0, 0)").run();
  await t.put("docs/t1", 1);
  const first = await site(t);
  check("one write recounts at most 10 keys", first > 2 && first <= 2 + 10 * 1000, String(first));
  for (let i = 2; i < 7; i++) await t.put(`docs/t${i}`, 1);
  check("later writes finish it", (await site(t)) === (await inR2(t)), `${await site(t)} vs ${await inR2(t)}`);
  check("and drop the registration", (await rows(t, "SELECT COUNT(*) AS n FROM usage_reservations")) === 0 && (await meta(t, "resync:j")) === null);
});
summary();
