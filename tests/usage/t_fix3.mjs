// Regression tests for the third re-review. usage: node t_fix3.mjs ./new.mjs
import { boot, check as rawCheck, summary, MB } from "./lib.mjs";
const bundle = process.argv[2];
let G = "";
const check = (n, c, d) => rawCheck(`[${G}] ${n}`, !!c, d);
const Q = (user, site = 100 * MB, extra = {}) => ({ QUOTA_USER_BYTES: String(user), QUOTA_SITE_BYTES: String(site), ...extra });
async function group(name, env, fn) {
  G = name; let t;
  try { t = await boot(bundle, env); await fn(t); }
  catch (e) { check("group completed", false, String(e?.message || e).slice(0, 200)); }
  finally { try { await t?.dispose(); } catch {} }
}
const hook = (h) => ({ "x-test-hook": h });
const url = (k, id, extra = "") => `/api/write/items/${k}?uploadId=${id}${extra}`;
const part = (t, k, id, n, bytes, who) => t.f(url(k, id, `&partNumber=${n}`), { method: "PUT", body: t.buf(bytes), headers: { "Content-Length": String(bytes) } }, who);
const done = (t, k, id, parts, who) => t.f(url(k, id), { method: "POST", body: JSON.stringify({ parts }) }, who);
const abort = (t, k, id, who) => t.f(url(k, id), { method: "DELETE" }, who);

// an upload that exists in R2 with no reservation row; another account that can write the path attacks it
async function attack(t, k, uploadId) {
  const mine = await t.bucket.resumeMultipartUpload(k, uploadId).uploadPart(1, t.buf(10));
  const p = await part(t, k, uploadId, 2, 1000, "bob");
  check("another account's part upload is refused", p.status === 409, String(p.status));
  const tag = p.status === 200 ? { partNumber: 2, etag: p.headers.get("etag") } : { partNumber: 1, etag: mine.etag };
  const c = await done(t, k, uploadId, [tag], "bob");
  check("another account's completion is refused", c.status === 409, String(c.status));
  const obj = await t.bucket.head(k);
  check("nothing is written under the victim's name", obj === null, JSON.stringify(obj && { size: obj.size, ...obj.customMetadata }));
  const a = await abort(t, k, uploadId, "bob");
  check("another account's abort is refused", a.status === 409, String(a.status));
  const still = await t.bucket.resumeMultipartUpload(k, uploadId).uploadPart(3, t.buf(10)).then(() => true, () => false);
  check("the victim's upload is left alone", still);
}
for (const [label, extra] of [["fail-open", {}], ["fail-closed", { QUOTA_FAIL_CLOSED: "true" }]]) {
  await group(`C1 upload with no reservation, pre-upgrade (${label})`, Q(8 * MB, 100 * MB, extra), async (t) => {
    await t.put("docs/seed", 1);
    const mp = await t.bucket.createMultipartUpload("docs/v.bin", { customMetadata: { "fd-owner": "alice" } });
    await attack(t, "docs/v.bin", mp.uploadId);
    check("the victim is charged nothing", (await t.usage()).me.bytes === 1);
  });
  await group(`C1 reservation cannot be recorded at creation (${label})`, Q(8 * MB, 100 * MB, extra), async (t) => {
    await t.put("docs/seed", 1);
    const r = await t.f("/api/write/items/docs/v.bin?uploads", { method: "POST", headers: hook("dbfail=INTO usage_reservations") });
    check("no upload is created", r.status === 503, String(r.status));
  });
}

// R2 operations for one small directory COPY / MOVE, with `unrelated` other keys in the bucket
async function cost(method, unrelated) {
  let n;
  await group(`C2 ${method} with ${unrelated} unrelated keys`, Q(50 * MB), async (t) => {
    for (let i = 0; i < unrelated; i += 300) await Promise.all(Array.from({ length: Math.min(300, unrelated - i) }, (_, j) => t.bucket.put(`bulk/n${String(i + j).padStart(6, "0")}`, "x")));
    for (let i = 0; i < 100 && !(await t.usage("root")).initialized; i++) {}
    for (let i = 0; i < 5; i++) await t.put(`docs/src/f${i}`, 100);
    await t.f("/__ops", {}, null);
    const r = await t.dav(method, "docs/src/", { headers: { Destination: "http://t.test/dav/docs/dst/", ...hook("count") } });
    const ops = await (await t.f("/__ops", {}, null)).json();
    n = ops.list + ops.head;
    check("succeeds", r.status === 201, String(r.status));
    check("list+head calls stay small", n <= 60, JSON.stringify(ops));
    const want = unrelated + (method === "COPY" ? 1000 : 500);
    check("counters exact", (await t.counters()).site.bytes === want, `${(await t.counters()).site.bytes} want ${want}`);
  });
  return n;
}
for (const m of ["COPY", "MOVE"]) {
  const small = await cost(m, 200), big = await cost(m, process.env.TEST_SMALL ? 1000 : 4000);
  G = `C2 ${m}`;
  check("the cost does not grow with the bucket", big <= small + 2, `200 keys: ${small}, more keys: ${big}`);
}

await group("C2 ledger stays exact across mixed key layouts", Q(50 * MB), async (t) => {
  const names = [];
  for (let i = 0; i < 12; i++) names.push(`a${i}`, `sub${i}/x`, `sub/deep/er/${i}`, `中文 ${i}`, `😀${i}`, `～${i}`);
  for (let i = 0; i < 300; i += 1) await t.bucket.put(`docs/src/sub/deep/between-${String(i).padStart(4, "0")}.skip`, "x");
  for (let i = 0; i < 100 && !(await t.usage("root")).initialized; i++) {}
  for (const n of names) await t.put("docs/src/" + encodeURI(n), 7);
  const env = async () => { const c = (await t.counters()).site, all = []; let cursor; do { const l = await t.bucket.list({ cursor }); all.push(...l.objects); cursor = l.truncated ? l.cursor : undefined; } while (cursor); return [c.bytes, all.reduce((s, o) => s + o.size, 0)]; };
  const same = async (what) => { const [counted, real] = await env(); check(`counters match R2 after ${what}`, counted === real, `${counted} vs ${real}`); };
  await same("uploads");
  await t.dav("DELETE", "docs/src/sub/");
  await same("directory delete");
  check("copy", (await t.dav("COPY", "docs/src/", { headers: { Destination: "http://t.test/dav/docs/dst/" } })).status === 201);
  await same("directory COPY");
  check("move", (await t.dav("MOVE", "docs/dst/", { headers: { Destination: "http://t.test/dav/docs/moved/" } })).status === 201);
  await same("directory MOVE");
});
summary();
