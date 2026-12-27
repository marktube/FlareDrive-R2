// Regression tests for the security-review defects 1-10 and lows. usage: node t_fix.mjs ./new.mjs [filter]
import { boot, check as rawCheck, summary, tally, MB } from "./lib.mjs";
const bundle = process.argv[2], only = process.argv[3];
let G = "";
const check = (n, c, d) => rawCheck(`[${G}] ${n}`, !!c, d);
const Q = (user, site, extra = {}) => ({ QUOTA_USER_BYTES: String(user), QUOTA_SITE_BYTES: String(site), ...extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);
async function group(name, env, fn) {
  if (only && !name.startsWith(only)) return;
  G = name; let t;
  const timer = new Promise((_, rej) => setTimeout(() => rej(new Error("group timeout")), 240000).unref());
  try { t = await boot(bundle, env); await Promise.race([fn(t), timer]); }
  catch (e) { check("group completed", false, String(e?.message || e).slice(0, 200)); }
  finally { try { await t?.dispose(); } catch {} }
}
const r2bytes = async (t) => (await t.truth()).bytes;
const site = async (t) => (await t.counters()).site.bytes;
const allR2 = async (t) => { let n = 0, c; for (;;) { const l = await t.bucket.list({ cursor: c }); for (const o of l.objects) n += o.size; if (!l.truncated) return n; c = l.cursor; } };
const PART = 5 * 1024 * 1024;
const mp = {
  create: async (t, path, who = "alice", headers = {}) => { const r = await t.f(`/api/write/items/${path}?uploads`, { method: "POST", headers }, who); return { r, id: r.status === 200 ? (await r.json()).uploadId : null }; },
  part: (t, path, id, n, size, who = "alice", headers = {}) => t.f(`/api/write/items/${path}?uploadId=${id}&partNumber=${n}`, { method: "PUT", body: t.buf(size), headers: { "Content-Length": String(size), ...headers } }, who),
  done: (t, path, id, parts, who = "alice") => t.f(`/api/write/items/${path}?uploadId=${id}`, { method: "POST", body: JSON.stringify({ parts }) }, who),
  abort: (t, path, id, who = "alice", headers = {}) => t.f(`/api/write/items/${path}?uploadId=${id}`, { method: "DELETE", headers }, who),
};
const etagOf = (n, r) => ({ partNumber: n, etag: r.headers.get("etag") });

await group("D1 folder markers", Q(1 * MB, 100 * MB), async (t) => {
  const r = await t.put("docs/_$folder$", 5 * MB);
  check("web PUT of a 5 MB marker under a 1 MB quota is refused", r.status === 507, String(r.status));
  check("nothing stored", (await allR2(t)) === 0, String(await allR2(t)));
  const c = await mp.create(t, "docs/x/_$folder$", "alice", { "fd-size": String(5 * MB) });
  check("multipart create for a marker over quota is refused", c.r.status === 507, String(c.r.status));
  const c2 = await mp.create(t, "docs/y/_$folder$");
  const p = c2.id ? await mp.part(t, "docs/y/_$folder$", c2.id, 1, 2 * MB) : null;
  check("multipart part for a marker over quota is refused", !p || p.status === 507, String(p?.status));
  check("zero-byte marker still works", (await t.put("docs/z/_$folder$", 0)).status === 200);
  check("MKCOL still works", (await t.dav("MKCOL", "newdir/")).status === 201);
  await t.put("docs/n/_$folder$", 1000);
  const u = await t.usage();
  check("a non-empty marker that fits is counted", u.me.bytes === 1000, JSON.stringify(u.me));
});

await group("D2 failed part keeps the reservation", Q(12 * MB, 100 * MB), async (t) => {
  const { id } = await mp.create(t, "docs/big.bin");
  const parts = [];
  for (let n = 1; n <= 3; n++) {
    const r = await mp.part(t, "docs/big.bin", id, n, PART);
    if (r.status === 200) parts.push(etagOf(n, r)); else break;
    await mp.part(t, "docs/big.bin", id, 0, 10);                        // invalid part number: R2 rejects it
    await mp.part(t, "docs/big.bin", id, 9, 100, "alice", { "x-test-cl": "200" }); // body shorter than declared
  }
  const res = await t.activeRes();
  check("third 5 MiB part is refused despite the failed parts in between", parts.length === 2, `accepted=${parts.length} res=${JSON.stringify(res.map((x) => x.bytes))}`);
  await mp.done(t, "docs/big.bin", id, parts);
  check("no object larger than the quota can be assembled", (await r2bytes(t)) <= 12 * MB, String(await r2bytes(t)));
});

await group("D3 expired multipart is rechecked", Q(12 * MB, 100 * MB), async (t) => {
  const a = await mp.create(t, "docs/a.bin"), b = await mp.create(t, "docs/b.bin");
  const pa = await mp.part(t, "docs/a.bin", a.id, 1, PART), pb = await mp.part(t, "docs/b.bin", b.id, 1, PART);
  await t.db.prepare("UPDATE usage_reservations SET expires = ?1").bind(now() - 10).run();
  check("the freed space is granted to someone else", (await t.put("docs/other.bin", 9 * MB)).status === 200);
  const g = await mp.part(t, "docs/b.bin", b.id, 2, PART);
  check("growing an expired upload that no longer fits is refused", g.status === 507, String(g.status));
  const d = await mp.done(t, "docs/a.bin", a.id, [etagOf(1, pa)]);
  check("completing an expired upload that no longer fits is refused", d.status === 507, String(d.status));
  check("R2 stays within quota", (await r2bytes(t)) <= 12 * MB, String(await r2bytes(t)));
});

await group("D3 failed abort does not free quota", Q(12 * MB, 100 * MB), async (t) => {
  const a = await mp.create(t, "docs/a.bin");
  await mp.part(t, "docs/a.bin", a.id, 1, PART);
  const r = await mp.abort(t, "docs/a.bin", a.id, "alice", { "x-test-hook": "abortfail" });
  check("failed abort is reported", r.status !== 204, String(r.status));
  check("quota stays held", (await t.put("docs/other.bin", 9 * MB)).status === 507);
});

const lag = { "x-test-hook": "deldelay=300" }; // hold the R2 delete so the requests really overlap
const webDel = (t, p) => t.f(`/api/write/items/${p}`, { method: "DELETE", headers: lag });
for (const [label, del] of [["web", webDel], ["DAV", (t, p) => t.dav("DELETE", p, { headers: lag })]]) {
  await group(`D4 duplicate deletes ${label}`, Q(8 * MB, 100 * MB), async (t) => {
    await t.put("docs/a.bin", 2 * MB); await t.put("docs/b.bin", 3 * MB);
    await Promise.all(Array.from({ length: 8 }, () => del(t, "docs/a.bin")));
    check("8 parallel deletes of one file credit it once", (await site(t)) === 3 * MB && (await t.usage()).me.bytes === 3 * MB, `site=${await site(t)}`);
  });
}
await group("D4 duplicate directory deletes", Q(20 * MB, 100 * MB), async (t) => {
  for (let i = 0; i < 4; i++) await t.put(`docs/d/f${i}.bin`, MB);
  await t.put("docs/keep.bin", 3 * MB);
  await Promise.all(Array.from({ length: 4 }, () => t.dav("DELETE", "docs/d/", { headers: lag })));
  check("parallel recursive deletes credit each file once", (await site(t)) === 3 * MB, `site=${await site(t)}`);
});

await group("D5 backfill lease loser", Q(8 * MB, 100 * MB), async (t) => {
  await t.bucket.put("docs/old.bin", new Uint8Array(7 * MB), { customMetadata: { "fd-owner": "alice" } });
  await t.db.prepare("CREATE TABLE IF NOT EXISTS usage_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)").run();
  await t.db.prepare("INSERT INTO usage_meta (k, v) VALUES ('backfill_lease', ?1)").bind(String(now())).run(); // someone else is scanning
  const r = await t.put("docs/new.bin", 7 * MB);
  check("net-new write is not granted against uninitialized counters", r.status === 503, String(r.status));
  check("deletes keep working meanwhile", (await t.del("docs/old.bin")).status === 204);
});
await group("D5 resumable paged backfill", Q(8 * MB, 100 * MB, { QUOTA_BACKFILL_PAGE_SIZE: "1", QUOTA_BACKFILL_PAGES: "2" }), async (t) => {
  for (let i = 0; i < 7; i++) await t.bucket.put(`docs/o${i}.bin`, new Uint8Array(MB), { customMetadata: { "fd-owner": "alice" } });
  const r = await t.put("docs/new.bin", 2 * MB);
  check("first write during a multi-request backfill → 503", r.status === 503 && (await r.json()).code === "accounting_initializing", String(r.status));
  check("shrinking overwrite works during backfill", (await t.put("docs/o6.bin", 10)).status === 200);
  check("delete works during backfill", (await t.del("docs/o5.bin")).status === 204);
  for (let i = 0; i < 8; i++) await t.usage();
  const u = await t.usage();
  check("backfill completes across requests with exact totals", u.initialized === true && u.me.bytes === 5 * MB + 10, JSON.stringify(u.me));
  check("quota then enforced", (await t.put("docs/new.bin", 4 * MB)).status === 507);
});
if (!process.env.TEST_SMALL) await group("D5 bucket beyond 20k objects", Q(20_500, 100 * MB), async (t) => {
  for (let i = 0; i < 20_100; i += 300) await Promise.all(Array.from({ length: Math.min(300, 20_100 - i) }, (_, j) => t.bucket.put(`docs/n${String(i + j).padStart(6, "0")}`, "x", { customMetadata: { "fd-owner": "alice" } })));
  let st = [];
  for (let i = 0; i < 60; i++) { const r = await t.put("docs/big.bin", 1000); st.push(r.status); if (r.status !== 503) break; }
  check("write over the real remaining quota is never accepted on a truncated scan", !st.includes(200), JSON.stringify(st));
  check("backfill of 20,100 objects finishes and enforcement applies", st.at(-1) === 507, JSON.stringify(st));
});

await group("D6 MOVE staging counts against the site", Q(100 * MB, 8 * MB), async (t) => {
  await t.put("docs/a.bin", 5 * MB);
  const r = await t.dav("MOVE", "docs/a.bin", { headers: { Destination: "http://t.test/dav/docs/b.bin" } });
  check("a move whose transient copy would pass the ceiling is refused", r.status === 507, String(r.status));
  check("source untouched", (await t.bucket.head("docs/a.bin")) !== null);
  await t.put("docs/s.bin", MB);
  check("a move that fits is allowed", (await t.dav("MOVE", "docs/s.bin", { headers: { Destination: "http://t.test/dav/docs/s2.bin" } })).status === 201);
  check("no reservation left", (await t.activeRes()).length === 0);
});
await group("D6 near-quota rename still works", Q(5 * MB, 100 * MB), async (t) => {
  await t.put("docs/d/a.bin", 5 * MB);
  check("directory MOVE at full account quota works", (await t.dav("MOVE", "docs/d/", { headers: { Destination: "http://t.test/dav/docs/e/" } })).status === 201);
  check("totals unchanged", (await t.usage()).me.bytes === 5 * MB);
});
await group("D6 orphan staging swept on writes", Q(8 * MB, 100 * MB, { QUOTA_STAGING_MAX_AGE: "0" }), async (t) => {
  await t.bucket.put("_$flaredrive$/staging/dead/x", new Uint8Array(1000));
  await sleep(20);
  await t.put("docs/a.bin", 10);
  check("an ordinary write removes orphan staging", (await t.bucket.head("_$flaredrive$/staging/dead/x")) === null);
});

await group("D7 malformed Content-Length", Q(8 * MB, 100 * MB), async (t) => {
  const bad = ["abc", "-5", "1.5", "5, 5", "99999999999999999999", "0x10"];
  const { id } = await mp.create(t, "docs/mp.bin");
  for (const [label, go] of [["DAV PUT", (v, i) => t.dput(`docs/d${i}.bin`, 1000, "alice", { "x-test-cl": v })],
                             ["web PUT", (v, i) => t.put(`docs/w${i}.bin`, 1000, "alice", { "x-test-cl": v })],
                             ["part PUT", (v) => mp.part(t, "docs/mp.bin", id, 1, 1000, "alice", { "x-test-cl": v })]]) {
    const st = []; for (let i = 0; i < bad.length; i++) st.push((await go(bad[i], i)).status);
    check(`${label}: every malformed value → 400`, st.every((s) => s === 400), JSON.stringify(st));
  }
  check("nothing stored", (await allR2(t)) === 0, String(await allR2(t)));
  await t.dput("docs/lie.bin", MB, "alice", { "x-test-cl": "10" });
  check("DAV body longer than declared is not stored", ((await t.bucket.head("docs/lie.bin"))?.size ?? 0) <= 10);
  await t.put("docs/lie2.bin", MB, "alice", { "x-test-cl": "10" });
  check("web body longer than declared is not stored", ((await t.bucket.head("docs/lie2.bin"))?.size ?? 0) <= 10);
  check("chunked DAV PUT still works", (await t.f("/dav/docs/c.bin", { method: "PUT", body: new ReadableStream({ start(c) { c.enqueue(t.buf(100)); c.close(); } }), duplex: "half" })).status === 201);
  check("Content-Length 0 still works (DAV, web)", (await t.dput("docs/e.bin", 0)).status === 201 && (await t.put("docs/e2.bin", 0)).status === 200);
  check("counters match R2", (await site(t)) === (await r2bytes(t)));
});

// a PUT whose body we drip by hand
function drip(t, path, total) {
  let ctl; const body = new ReadableStream({ start(c) { ctl = c; } });
  ctl.enqueue(t.buf(1000));
  const res = t.f(path, { method: "PUT", body, duplex: "half", headers: { "Content-Length": String(total) } });
  return { res, finish: () => { ctl.enqueue(t.buf(total - 1000)); ctl.close(); } };
}
const waitRes = async (t) => { for (let i = 0; i < 60; i++) { try { if ((await t.activeRes()).length) return true; } catch {} await sleep(50); } return false; };
for (const [label, base] of [["web", "/api/write/items/"], ["DAV", "/dav/"]]) {
  await group(`D8 expiry mid-upload ${label}`, Q(8 * MB, 100 * MB, { QUOTA_HEARTBEAT_SECONDS: "3600" }), async (t) => {
    const d = drip(t, base + "docs/slow.bin", 6 * MB);
    check("upload holds a reservation while streaming", await waitRes(t));
    await t.db.prepare("UPDATE usage_reservations SET expires = ?1").bind(now() - 10).run();
    check("space re-granted to another upload", (await t.put("docs/fast.bin", 6 * MB)).status === 200);
    d.finish();
    const r = await d.res;
    check("the slow upload is refused at commit", r.status === 507, String(r.status));
    check("and its new object is rolled back", (await t.bucket.head("docs/slow.bin")) === null && (await r2bytes(t)) === 6 * MB, String(await r2bytes(t)));
    check("counters match", (await site(t)) === 6 * MB);
  });
}
await group("D8 heartbeat renews", Q(8 * MB, 100 * MB, { QUOTA_HEARTBEAT_SECONDS: "1" }), async (t) => {
  const d = drip(t, "/api/write/items/docs/slow.bin", 6 * MB);
  await waitRes(t);
  await t.db.prepare("UPDATE usage_reservations SET expires = ?1").bind(now() + 30).run();
  await sleep(2500);
  const row = (await t.activeRes())[0];
  check("a live request's reservation is extended", row && row.expires > now() + 300, JSON.stringify(row?.expires - now()));
  d.finish();
  check("and completes", (await d.res).status === 200);
});

await group("D9 aborted directory COPY is accounted", Q(20 * MB, 100 * MB), async (t) => {
  for (const n of ["a", "b", "c"]) await t.put(`docs/src/${n}.bin`, MB);
  await t.put("docs/dst/a.bin", 10); // gets overwritten before the failure, so it stays
  const r = await t.dav("COPY", "docs/src/", { headers: { Destination: "http://t.test/dav/docs/dst/", "x-test-hook": "failput=docs/dst/b.bin" } });
  check("copy reports failure", r.status >= 500, String(r.status));
  check("the overwritten destination file keeps the new content", (await t.bucket.head("docs/dst/a.bin"))?.size === MB);
  check("counters include them", (await site(t)) === (await r2bytes(t)), `${await site(t)} vs ${await r2bytes(t)}`);
  check("no reservation left", (await t.activeRes()).length === 0);
});

// both requests have looked at the destination before either writes, however loaded the machine is
const slow = { "x-test-hook": "putbarrier=2" };
await group("D10 concurrent create", Q(20 * MB, 100 * MB), async (t) => {
  const [a, b] = await Promise.all([t.put("docs/n.bin", 10, "alice", slow), t.put("docs/n.bin", 2 * MB, "alice", slow)]);
  check("web: exactly one of two creates wins, loser 412", [a.status, b.status].sort().join() === "200,412", `${a.status},${b.status}`);
  check("web: charged the size that is stored", (await site(t)) === (await r2bytes(t)), `${await site(t)} vs ${await r2bytes(t)}`);
  const [c, d] = await Promise.all([t.dput("docs/m.bin", 10, "alice", slow), t.dput("docs/m.bin", MB, "alice", slow)]);
  check("DAV: exactly one wins, loser 412", [c.status, d.status].sort().join() === "201,412", `${c.status},${d.status}`);
});
await group("D10 concurrent overwrite", Q(20 * MB, 100 * MB), async (t) => {
  await t.put("docs/o.bin", 100);
  const [a, b] = await Promise.all([t.put("docs/o.bin", 10, "alice", slow), t.put("docs/o.bin", 2 * MB, "bob", slow)]);
  check("one overwrite wins, loser 412", [a.status, b.status].sort().join() === "200,412", `${a.status},${b.status}`);
  check("counters match", (await site(t)) === (await r2bytes(t)));
});
await group("D10 delete racing a rewrite", Q(20 * MB, 100 * MB), async (t) => {
  await t.put("docs/r.bin", MB); await t.put("docs/keep.bin", 3 * MB);
  const del = t.f("/api/write/items/docs/r.bin", { method: "DELETE", headers: { "x-test-hook": "deldelay=500" } });
  await sleep(150);
  await t.put("docs/r.bin", 2 * MB);
  await del;
  check("counters match R2 afterwards", (await site(t)) === (await r2bytes(t)), `${await site(t)} vs ${await r2bytes(t)}`);
});

const dest = (p, extra = {}) => ({ headers: { Destination: "http://t.test/dav/" + p, ...extra } });
const Z = "z".repeat(930), longDir = "D" + "x".repeat(100);
await group("M1 failed MOVE leaves no copies", Q(12 * MB, 500 * MB), async (t) => {
  await t.put("S/a", 10 * MB); await t.put("S/" + Z, 1);
  await t.dav("MKCOL", longDir + "/");
  const r = await t.dav("MOVE", "S/", dest(longDir + "/"));
  check("over-long target refused up front", r.status === 400, String(r.status));
  check("nothing duplicated", (await r2bytes(t)) === 10 * MB + 1, String(await r2bytes(t)));
  await t.put("T/a", MB); await t.put("T/b", MB); await t.dav("MKCOL", "E/");
  await t.dav("MOVE", "T/", dest("E/", { "x-test-hook": "failput=E/b" }));
  check("files newly created by a failed MOVE are rolled back", (await t.bucket.head("E/a")) === null && (await t.bucket.head("T/a")) !== null);
});
await group("M2 directory COPY gets no advance credit", Q(21 * MB, 500 * MB), async (t) => {
  await t.put("S/a0", 10 * MB); await t.put("D/old", 10 * MB);
  const p = t.dav("COPY", "S/", dest("D/", { "x-test-hook": "putdelay=800" }));
  await sleep(300);
  await t.del("D/old"); await t.put("docs/n", 7 * MB);
  await p;
  check("delete during COPY does not count the space twice", (await r2bytes(t)) <= 21 * MB, String(await r2bytes(t)));
});
await group("M3 parallel MOVEs of one source", Q(12 * MB, 500 * MB), async (t) => {
  await t.put("docs/a", 10 * MB);
  const rs = await Promise.all([1, 2, 3, 4, 5].map((i) => t.dav("MOVE", "docs/a", dest("docs/m" + i, { "x-test-hook": "putdelay=1000" }))));
  const st = rs.map((r) => r.status);
  check("only one MOVE wins", st.filter((s) => s === 201).length === 1, st.join());
  check("one copy in R2", (await r2bytes(t)) === 10 * MB, String(await r2bytes(t)));
  check("no reservation left", (await t.activeRes()).length === 0);
});
await group("M3 source deleted during MOVE", Q(12 * MB, 500 * MB), async (t) => {
  await t.put("docs/a", 10 * MB);
  const p = t.dav("MOVE", "docs/a", dest("docs/b", { "x-test-hook": "putdelay=1200" }));
  await sleep(500);
  await t.del("docs/a");
  const r = await t.put("docs/c", 10 * MB);
  check("space freed by deleting a moving source is not granted again", r.status === 507, String(r.status));
  await p;
  check("R2 within quota", (await r2bytes(t)) <= 12 * MB, String(await r2bytes(t)));
});
await group("M4 source swapped during COPY", Q(12 * MB, 500 * MB), async (t) => {
  await t.put("S/a", 1); await t.put("S/b", 1);
  const ps = [1, 2, 3, 4].map((i) => t.dav("COPY", "S/", dest(`C${i}/`, { "x-test-hook": "putdelay=1500" })));
  await sleep(700);
  await t.put("S/b", 10 * MB);
  const st = (await Promise.all(ps)).map((r) => r.status);
  check("R2 within quota", (await r2bytes(t)) <= 12 * MB, `${await r2bytes(t)} ${st}`);
  check("counters match", (await site(t)) === (await r2bytes(t)));
});
await group("M5 multipart overwrite occupies extra space", Q(20 * MB, 25 * MB), async (t) => {
  const P = 10 * MB;
  await t.put("docs/a", P); await t.put("docs/b", P);
  const st = [];
  for (const k of ["docs/a", "docs/b"]) {
    const { id } = await mp.create(t, k);
    st.push(id ? (await mp.part(t, k, id, 1, P)).status : 507);
  }
  check("parts over a full quota are refused even as an overwrite", st.every((s) => s === 507), st.join());
});
await group("M6 request that dies mid-COPY is recounted", Q(50 * MB, 500 * MB), async (t) => {
  for (let i = 10; i < 30; i++) await t.put("S/f" + i, MB);
  await t.dav("COPY", "S/", dest("C/", { "x-test-hook": "budget=100" }));
  await t.db.prepare("UPDATE usage_reservations SET expires = 0").run();
  for (let i = 0; i < 4; i++) await t.put("docs/tick", 1);
  check("counters include everything left in R2", (await site(t)) === (await r2bytes(t)), `${await site(t)} vs ${await r2bytes(t)}`);
});
await group("M6 directory size cap", Q(50 * MB, 500 * MB, { DAV_MAX_COPY_FILES: "3" }), async (t) => {
  for (let i = 0; i < 4; i++) await t.put("S/f" + i, 10);
  for (const m of ["COPY", "MOVE"]) check(`${m} above the cap is refused before writing`, (await t.dav(m, "S/", dest("C/"))).status === 507);
  check("nothing written", (await r2bytes(t)) === 40);
});

await group("L lows", Q(12 * MB, 100 * MB, { QUOTA_MAX_PENDING_UPLOADS: "3" }), async (t) => {
  const a = await mp.create(t, "docs/a.bin", "alice", { "fd-size": String(6 * MB) });
  await mp.abort(t, "docs/WRONG.bin", a.id);
  check("abort with the wrong key does not free quota", (await t.put("docs/o.bin", 7 * MB)).status === 507);
  await mp.abort(t, "docs/a.bin", a.id, "bob");
  check("another account cannot release it", (await t.put("docs/o.bin", 7 * MB)).status === 507);
  await mp.abort(t, "docs/a.bin", a.id);
  const st = []; for (let i = 0; i < 4; i++) st.push((await mp.create(t, `docs/p${i}.bin`)).r.status);
  check("concurrent multipart uploads per account are capped (429)", st.join() === "200,200,200,429", st.join());
  await t.put("docs/f.bin", 10);
  const fx = await t.f("/api/write/items/docs/f.bin?fixMetadata", { method: "POST", body: "{}" });
  check("fixMetadata response hides fd-owner", !(await fx.text()).includes("fd-owner"));
});
await group("L site refusal reveals no totals", Q(100 * MB, 5 * MB), async (t) => {
  await t.put("docs/a.bin", 4 * MB, "bob");
  const b = await (await t.put("docs/b.bin", 2 * MB)).json();
  check("non-admin gets no site used/limit", b.scope === "site" && b.used === undefined && b.limit === undefined && !/4\.0 MB|5\.0 MB/.test(b.error), JSON.stringify(b));
});
summary();
