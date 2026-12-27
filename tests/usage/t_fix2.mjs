// Regression tests for the second re-review. usage: node t_fix2.mjs ./new.mjs
import { boot, check as rawCheck, summary, MB } from "./lib.mjs";
const bundle = process.argv[2];
let G = "";
const check = (n, c, d) => rawCheck(`[${G}] ${n}`, !!c, d);
const Q = (user, site = 100 * MB, extra = {}) => ({ QUOTA_USER_BYTES: String(user), QUOTA_SITE_BYTES: String(site), ...extra });
const now = () => Math.floor(Date.now() / 1000);
async function group(name, env, fn) {
  G = name; let t;
  try { t = await boot(bundle, env); await fn(t); }
  catch (e) { check("group completed", false, String(e?.message || e).slice(0, 200)); }
  finally { try { await t?.dispose(); } catch {} }
}
const PART = 5 * 1024 * 1024;
const size = async (t, k) => (await t.bucket.head(k))?.size ?? null;
const site = async (t) => (await t.counters()).site.bytes;
const hook = (h) => ({ "x-test-hook": h });
const create = async (t, k, h = {}) => (await (await t.f(`/api/write/items/${k}?uploads`, { method: "POST", headers: h })).json()).uploadId;
const part = async (t, k, id, n, bytes, h = {}, who = "alice") => {
  const r = await t.f(`/api/write/items/${k}?uploadId=${id}&partNumber=${n}`, { method: "PUT", body: t.buf(bytes), headers: { "Content-Length": String(bytes), ...h } }, who);
  return { status: r.status, tag: { partNumber: n, etag: r.headers.get("etag") } };
};
const done = (t, k, id, parts, h = {}) => t.f(`/api/write/items/${k}?uploadId=${id}`, { method: "POST", body: JSON.stringify({ parts }), headers: h });
const noRecord = hook("dbfail=INTO usage_part"); // D1 cannot record parts (fail-open)
const noSync = hook("dbfail=(DELETE FROM|INSERT OR IGNORE INTO) usage_objects"); // ledger update fails

await group("B1 parts uploaded while D1 could not record them", Q(8 * MB), async (t) => {
  const id = await create(t, "docs/a.bin");
  const a = await part(t, "docs/a.bin", id, 1, PART, noRecord), b = await part(t, "docs/a.bin", id, 2, PART, noRecord);
  check("parts accepted (fail-open)", a.status === 200 && b.status === 200, `${a.status},${b.status}`);
  const r = await done(t, "docs/a.bin", id, [a.tag, b.tag]);
  check("completion is refused", r.status === 409, String(r.status));
  check("no over-quota object appears", (await size(t, "docs/a.bin")) === null, String(await size(t, "docs/a.bin")));
  check("no reservation left", (await t.activeRes()).length === 0);
});
for (const [label, extra] of [["fail-open", {}], ["fail-closed", { QUOTA_FAIL_CLOSED: "true" }]]) {
  await group(`B1 upload started before the upgrade (${label})`, Q(4 * MB, 100 * MB, extra), async (t) => {
    await t.put("docs/seed", 1);
    const mp = await t.bucket.createMultipartUpload("docs/old.bin");
    const p = await mp.uploadPart(1, t.buf(PART));
    const r = await done(t, "docs/old.bin", mp.uploadId, [{ partNumber: 1, etag: p.etag }]);
    check("completion is refused", r.status === 409, String(r.status));
    check("no over-quota object appears", (await size(t, "docs/old.bin")) === null);
  });
}
await group("B1 part replaced by a bigger one that was not recorded", Q(4 * MB), async (t) => {
  const id = await create(t, "docs/a.bin");
  await part(t, "docs/a.bin", id, 1, 10);
  const big = await part(t, "docs/a.bin", id, 1, PART, noRecord);
  const r = await done(t, "docs/a.bin", id, [big.tag]);
  check("completion is refused despite the older, smaller record", r.status === 409, String(r.status));
  check("no over-quota object appears", (await size(t, "docs/a.bin")) === null);
});
await group("B1 ordinary uploads still complete", Q(20 * MB), async (t) => {
  const id = await create(t, "docs/a.bin");
  await part(t, "docs/a.bin", id, 1, PART);
  const p1 = await part(t, "docs/a.bin", id, 1, PART), p2 = await part(t, "docs/a.bin", id, 2, 100);
  const r = await done(t, "docs/a.bin", id, [p1.tag, p2.tag]);
  check("two parts, one re-sent", r.status === 200 && (await site(t)) === PART + 100, `${r.status} ${await site(t)}`);
  const left = await t.db.prepare("SELECT (SELECT COUNT(*) FROM usage_parts) + (SELECT COUNT(*) FROM usage_reservations) AS n").first();
  check("no rows left behind", left.n === 0, String(left.n));
});

for (const [label, age] of [["within the sweep grace", 10], ["past the sweep grace", 7200]]) {
  await group(`B2 completed but not counted, ${label}`, Q(8 * MB), async (t) => {
    const id = await create(t, "docs/a.bin");
    const p = await part(t, "docs/a.bin", id, 1, PART);
    check("complete succeeds although the ledger update fails", (await done(t, "docs/a.bin", id, [p.tag], noSync)).status === 200);
    await t.db.prepare("UPDATE usage_reservations SET expires = ?1 WHERE kind = 'mp'").bind(now() - age).run();
    await t.put("docs/tick", 1);
    check("the next write counts the object", (await site(t)) === PART + 1, String(await site(t)));
    check("so the quota still applies", (await t.put("docs/b.bin", 4 * MB)).status === 507);
  });
}
await group("B2 admin sweep", Q(8 * MB), async (t) => {
  const id = await create(t, "docs/a.bin");
  const p = await part(t, "docs/a.bin", id, 1, PART);
  await done(t, "docs/a.bin", id, [p.tag], noSync);
  await t.db.prepare("UPDATE usage_reservations SET expires = ?1").bind(now() - 10).run();
  await t.admin({ action: "sweep" });
  check("sweep counts the object before releasing", (await site(t)) === PART, String(await site(t)));
});
await group("B2 client retries completion", Q(8 * MB), async (t) => {
  const id = await create(t, "docs/a.bin");
  const p = await part(t, "docs/a.bin", id, 1, PART);
  await done(t, "docs/a.bin", id, [p.tag], noSync);
  await done(t, "docs/a.bin", id, [p.tag]);
  check("the object is counted when the reservation is released", (await site(t)) === PART, String(await site(t)));
});
await group("B2 lapsed single-upload reservation", Q(8 * MB), async (t) => {
  await t.put("docs/seed", 1);
  await t.put("docs/a.bin", 5 * MB, "alice", noSync);
  await t.db.prepare("UPDATE usage_reservations SET expires = ?1").bind(now() - 7200).run();
  await t.admin({ action: "sweep" });
  await t.put("docs/tick", 1);
  check("sweep does not discard it before it is recounted", (await site(t)) === 5 * MB + 2, String(await site(t)));
});

await group("B1 parallel parts are counted together", Q(12 * MB), async (t) => {
  for (let round = 0; round < 3; round++) {
    const k = `docs/p${round}.bin`, id = await create(t, k);
    const rs = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => part(t, k, id, n, PART, hook("abortfail"))));
    const ok = rs.filter((r) => r.status === 200);
    check("accepted parts stay within the quota", ok.length <= 2, `accepted=${ok.length}`);
    await t.f(`/api/write/items/${k}?uploadId=${id}`, { method: "DELETE" });
  }
});
await group("B1 unreadable part records", Q(8 * MB), async (t) => {
  const id = await create(t, "docs/a.bin");
  const p = await part(t, "docs/a.bin", id, 1, PART, noRecord);
  const r = await done(t, "docs/a.bin", id, [p.tag], hook("dbfail=FROM usage_part_tags WHERE id = \\?1$"));
  check("completion is refused while records cannot be read", r.status === 503 && (await size(t, "docs/a.bin")) === null, String(r.status));
});

await group("L1 oversized and refused parts leave no record", Q(8 * MB), async (t) => {
  const id = await create(t, "docs/a.bin");
  const over = await part(t, "docs/a.bin", id, 1, 10, { "x-test-cl": "6000000000" });
  check("part above 5 GiB → 413", over.status === 413, String(over.status));
  const id2 = await create(t, "docs/b.bin");
  const r = await part(t, "docs/b.bin", id2, 1, 10, { "x-test-cl": "9000000", ...hook("abortfail") });
  const n = (await t.db.prepare("SELECT COUNT(*) AS n FROM usage_parts").first()).n;
  check("over-quota part refused and not recorded", r.status === 507 && n === 0, `${r.status} rows=${n}`);
});
await group("L2 ownership check fails closed", Q(20 * MB), async (t) => {
  const id = await create(t, "docs/a.bin");
  const p = await part(t, "docs/a.bin", id, 1, PART);
  const bad = hook("dbfail=SELECT owner, rkey FROM usage_reservations");
  const ab = await t.f(`/api/write/items/docs/a.bin?uploadId=${id}`, { method: "DELETE", headers: bad }, "bob");
  check("abort by another account is not let through", ab.status === 503, String(ab.status));
  check("part upload also refused", (await part(t, "docs/a.bin", id, 2, 10, bad, "bob")).status === 503);
  check("completion also refused", (await done(t, "docs/a.bin", id, [p.tag], bad)).status === 503);
  check("the owner's upload survives", (await done(t, "docs/a.bin", id, [p.tag])).status === 200);
});
await group("L3 reconcile repair removes deleted staging from the ledger", Q(8 * MB, 100 * MB, { QUOTA_STAGING_MAX_AGE: "0" }), async (t) => {
  await t.put("docs/a", 10);
  const k = "_$flaredrive$/staging/dead/x";
  await t.bucket.put(k, new Uint8Array(1000));
  await t.db.batch([
    t.db.prepare("INSERT INTO usage_objects (key, owner, top, bytes, files, present) VALUES (?1, '', '_$flaredrive$', 1000, 1, 1)").bind(k),
    t.db.prepare("UPDATE usage_counters SET bytes = bytes + 1000, files = files + 1 WHERE scope = 'site'"),
  ]);
  await new Promise((r) => setTimeout(r, 20));
  await t.admin({ action: "reconcile", repair: true });
  check("staging deleted", (await t.bucket.head(k)) === null);
  check("and no longer counted", (await site(t)) === 10, String(await site(t)));
});
summary();
