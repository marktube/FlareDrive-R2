// Usage accounting + quota suite. Real workerd (Miniflare R2 + D1) running the REAL handlers.
// usage: node t_usage.mjs ./new.mjs   (or ./base.mjs for the baseline contrast)
import { boot, check as rawCheck, summary, tally, MB } from "./lib.mjs";
const bundle = process.argv[2];
let G = "";
const check = (n, c, d) => rawCheck(`[${G}] ${n}`, !!c, d);
const Q = (user, site, extra = {}) => ({ QUOTA_USER_BYTES: String(user), QUOTA_SITE_BYTES: String(site), ...extra });
const now = () => Math.floor(Date.now() / 1000);

async function group(name, env, fn) {
  G = name;
  let t;
  try {
    t = await boot(bundle, env);
    await fn(t);
    // after every group: nothing may be left reserved
    let res = [];
    try { res = await t.activeRes(); } catch {}
    const leaked = res.filter((r) => r.kind === "put");
    check("no leaked single-write reservations", leaked.length === 0, JSON.stringify(leaked));
  } catch (e) {
    check("group completed without exception", false, String(e?.stack || e).split("\n").slice(0, 3).join(" | "));
  } finally { try { await t?.dispose(); } catch {} }
}
const j = async (r) => { try { return await r.clone().json(); } catch { return {}; } };
const counterMatchesTruth = async (t, label) => {
  const c = await t.counters().catch(() => null), tr = await t.truth();
  check(`${label}: site counter == R2 truth`, c && c.site.bytes === tr.bytes && c.site.files === tr.files, `counters=${JSON.stringify(c?.site)} truth=${tr.bytes}/${tr.files}`);
  const ok = c && Object.entries(tr.owner).every(([o, v]) => c.owner[o]?.bytes === v.bytes && c.owner[o]?.files === v.files);
  check(`${label}: per-owner counters == R2 truth`, ok, JSON.stringify({ c: c?.owner, tr: tr.owner }));
};

// ───────────────────────── 1. usage numbers vs seeded objects, backfill
await group("seed+backfill", Q(8 * MB, 20 * MB), async (t) => {
  const b = t.bucket;
  await b.put("legacy/a.bin", new Uint8Array(1000));                                            // legacy, unstamped
  await b.put("docs/b.bin", new Uint8Array(2000), { customMetadata: { "fd-owner": "alice" } });
  await b.put("docs/sub/c.bin", new Uint8Array(3000), { customMetadata: { "fd-owner": "bob" } });
  await b.put("docs/empty/_$folder$", new Uint8Array(0));                                       // folder marker: not counted
  await b.put("_$flaredrive$/shares/s.json", new Uint8Array(500));                              // internal: not counted
  await b.put("_$flaredrive$/thumbnails/" + "a".repeat(40) + ".png", new Uint8Array(700));      // thumbnail: counted (site)
  const u = await t.usage("root");
  check("usage endpoint enabled for admin", u.enabled === true, JSON.stringify(u).slice(0, 200));
  check("site total = 1000+2000+3000+700 bytes, 4 files", u.site?.bytes === 6700 && u.site?.files === 4, JSON.stringify(u.site));
  check("backfill initialised counters", u.initialized === true);
  const tops = Object.fromEntries((u.tops || []).map((x) => [x.name, x]));
  check("top 'docs' = 5000 bytes / 2 files", tops.docs?.bytes === 5000 && tops.docs?.files === 2, JSON.stringify(tops.docs));
  check("top 'legacy' = 1000 bytes / 1 file", tops.legacy?.bytes === 1000 && tops.legacy?.files === 1);
  const own = Object.fromEntries((u.owners || []).map((x) => [x.owner, x]));
  check("owner alice=2000, bob=3000", own.alice?.bytes === 2000 && own.bob?.bytes === 3000, JSON.stringify(own));
  check("unattributed ('') = legacy 1000 + thumbnail 700", own[""]?.bytes === 1700 && own[""]?.quota === null, JSON.stringify(own[""]));
  check("free-tier line and ceiling reported", u.site?.freeTier === 10_000_000_000 && u.site?.ceiling === 20 * MB);
  const ua = await t.usage("alice");
  check("alice sees own usage 2000", ua.me?.bytes === 2000 && ua.me?.files === 1, JSON.stringify(ua.me));
  check("alice's quota is 8 MB (default)", ua.me?.quota === 8 * MB);
  // new write after backfill is added on top
  const r = await t.put("docs/new.bin", 4000);
  check("PUT after backfill ok", r.status === 200, String(r.status));
  {
    const c = await t.counters(), tr = await t.truth();   // truth() skips _$flaredrive$/, counters include the 700 B thumbnail
    check("after seed+PUT: site counter == R2 truth + thumbnail", c.site.bytes === tr.bytes + 700 && c.site.files === tr.files + 1, `${JSON.stringify(c.site)} vs ${tr.bytes}/${tr.files}`);
    check("after seed+PUT: owners alice/bob match, '' = legacy + thumbnail", c.owner.alice.bytes === tr.owner.alice.bytes && c.owner.bob.bytes === tr.owner.bob.bytes && c.owner[""].bytes === tr.owner[""].bytes + 700, JSON.stringify(c.owner));
  }
  const wr = await b.head("docs/new.bin");
  check("new object stamped with fd-owner", wr?.customMetadata?.["fd-owner"] === "alice");
});

// ───────────────────────── 2. reconcile: detect and repair drift
await group("reconcile", Q(8 * MB, 20 * MB), async (t) => {
  await t.put("docs/a.bin", 1 * MB);
  await t.put("docs/b.bin", 2 * MB);
  await counterMatchesTruth(t, "baseline state");
  await t.bucket.put("docs/ghost.bin", new Uint8Array(4000), { customMetadata: { "fd-owner": "bob" } }); // bypass accounting
  await t.bucket.delete("docs/a.bin");                                                                   // bypass accounting
  const r1 = await t.admin({ action: "reconcile", repair: false });
  const o1 = await j(r1);
  check("check-only reports drift", r1.status === 200 && o1.drift?.length > 0 && o1.repaired === false, JSON.stringify(o1).slice(0, 300));
  const before = await t.counters().catch(() => null);
  check("check-only does not modify counters", before && before.site.bytes === 3 * MB, JSON.stringify(before?.site));
  const o2 = await j(await t.admin({ action: "reconcile", repair: true }));
  check("repair reports repaired", o2.repaired === true, JSON.stringify(o2).slice(0, 200));
  await counterMatchesTruth(t, "after repair");
  const o3 = await j(await t.admin({ action: "reconcile", repair: true }));
  check("repair is idempotent (no drift second time)", o3.drift?.length === 0, JSON.stringify(o3.drift));
  const na = await t.admin({ action: "reconcile" });
  const nr = await t.f("/api/usage", { method: "POST", body: JSON.stringify({ action: "reconcile", repair: true }) }, "alice");
  check("non-admin cannot reconcile (403)", nr.status === 403, String(nr.status));
  const anon = await t.f("/api/usage", {}, null);
  check("anonymous GET /api/usage = 401", anon.status === 401, String(anon.status));
});

// ───────────────────────── 3. web single PUT: at/over quota, exact boundary, overwrite net, shrink, delete
await group("web-put", Q(8 * MB, 100 * MB), async (t) => {
  let r = await t.put("docs/a.bin", 5 * MB);
  check("5 MB under 8 MB quota → 200", r.status === 200);
  r = await t.put("docs/b.bin", 4 * MB);
  let body = await j(r);
  check("another 4 MB would exceed → 507", r.status === 507, String(r.status));
  check("507 body carries code/scope/used/limit/needed", body.code === "quota_exceeded" && body.scope === "user" && body.used === 5 * MB && body.limit === 8 * MB && body.needed === 4 * MB, JSON.stringify(body));
  check("507 message is human readable for the UI (data.error)", typeof body.error === "string" && body.error.length > 5);
  check("refused file was not written", (await t.bucket.head("docs/b.bin")) === null);
  r = await t.put("docs/b.bin", 3 * MB);
  check("exactly filling the quota (5+3 = 8 MB) → 200", r.status === 200, String(r.status));
  r = await t.put("docs/c.bin", 1);
  check("one more byte → 507", r.status === 507, String(r.status));
  // overwrite: net size, not gross
  r = await t.put("docs/a.bin", 5 * MB);
  check("overwrite same size at full quota → 200 (net 0)", r.status === 200, String(r.status));
  r = await t.put("docs/a.bin", 5 * MB + 1);
  check("overwrite growing by 1 byte at full quota → 507", r.status === 507, String(r.status));
  r = await t.put("docs/a.bin", 1 * MB);
  check("overwrite shrinking at full quota → 200", r.status === 200, String(r.status));
  let u = await t.usage("alice");
  check("usage after shrink = 1+3 MB", u.me.bytes === 4 * MB, String(u.me.bytes));
  r = await t.put("docs/c.bin", 4 * MB);
  check("freed room can be reused → 200", r.status === 200, String(r.status));
  // delete frees quota
  r = await t.put("docs/d.bin", 1);
  check("full again → 507", r.status === 507);
  r = await t.del("docs/c.bin");
  check("delete → 204", r.status === 204, String(r.status));
  u = await t.usage("alice");
  check("delete freed 4 MB", u.me.bytes === 4 * MB && u.me.files === 2, JSON.stringify(u.me));
  r = await t.put("docs/d.bin", 4 * MB);
  check("PUT after delete → 200", r.status === 200);
  await counterMatchesTruth(t, "web-put end");
  // If-None-Match: * refusal must not leak a reservation or counter
  await t.del("docs/a.bin");   // headroom, so the 412 (not 507) is what we observe
  const before = (await t.counters()).site.bytes;
  r = await t.put("docs/d.bin", 1000, "alice", { "If-None-Match": "*" });
  check("If-None-Match:* on existing → 412, counters unchanged", r.status === 412 && (await t.counters()).site.bytes === before, String(r.status));
  // lowering the quota: over-quota user can still shrink / delete but not grow
  await t.admin({ action: "quota", owner: "alice", bytes: 2 * MB });
  r = await t.put("docs/e.bin", 10);
  check("user over (lowered) quota cannot add", r.status === 507);
  r = await t.put("docs/d.bin", 1 * MB);
  check("user over quota CAN shrink a file by overwrite", r.status === 200, String(r.status));
  r = await t.del("docs/a.bin");
  check("user over quota CAN delete", r.status === 204);
  await t.admin({ action: "quota", owner: "alice", bytes: null });
  r = await t.put("docs/e.bin", 10);
  check("quota reset to default → writes allowed again", r.status === 200);
  // zero quota = read-only-ish
  await t.admin({ action: "quota", owner: "bob", bytes: 0 });
  r = await t.put("docs/z.bin", 1, "bob");
  check("quota 0 user: any write → 507", r.status === 507);
  r = await t.put("docs/empty.bin", 0, "bob");
  check("quota 0 user: 0-byte write is net zero → allowed", r.status === 200, String(r.status));
});

// ───────────────────────── 4. ownership/overwrite by another user, admin exemption, site ceiling
await group("owners+admin+site", Q(8 * MB, 12 * MB), async (t) => {
  let r = await t.put("docs/shared.bin", 3 * MB, "alice");
  r = await t.put("docs/shared.bin", 2 * MB, "bob");
  check("bob overwrites alice's file → 200", r.status === 200);
  let ua = await t.usage("alice"), ub = await t.usage("bob");
  check("ownership moves to last writer (alice 0, bob 2 MB)", ua.me.bytes === 0 && ub.me.bytes === 2 * MB, JSON.stringify([ua.me, ub.me]));
  r = await t.put("docs/big.bin", 7 * MB, "root");
  check("admin exempt from per-user quota (7 MB < 8 MB anyway)", r.status === 200);
  r = await t.put("docs/big2.bin", 9 * MB, "root");
  check("admin 9 MB: over per-user 8 MB but exempt; site 2+7+9=18 > 12 MB ceiling → 507 scope=site", r.status === 507 && (await j(r)).scope === "site", `${r.status} ${JSON.stringify(await j(r))}`);
  r = await t.put("docs/big2.bin", 3 * MB, "root");
  check("admin 3 MB fits ceiling (2+7+3=12) → 200", r.status === 200, String(r.status));
  r = await t.put("docs/x.bin", 1, "alice");
  const b = await j(r);
  check("site ceiling refuses ordinary user too (scope=site)", r.status === 507 && b.scope === "site", `${r.status} ${JSON.stringify(b)}`);
  const ur = await t.usage("root");
  check("admin /me shows exempt, quota null", ur.me.exempt === true && ur.me.quota === null);
  await t.del("docs/big2.bin", "root");
  r = await t.put("docs/x.bin", 1, "alice");
  check("after delete, site has room again → 200", r.status === 200);
});
await group("admin-not-exempt", Q(4 * MB, 100 * MB, { QUOTA_ADMIN_EXEMPT: "false" }), async (t) => {
  let r = await t.put("docs/a.bin", 5 * MB, "root");
  check("QUOTA_ADMIN_EXEMPT=false → admin subject to per-user quota", r.status === 507 && (await j(r)).scope === "user", String(r.status));
  r = await t.put("docs/a.bin", 3 * MB, "root");
  check("admin within quota → 200", r.status === 200);
});

// ───────────────────────── 5. races
await group("race-user", Q(8 * MB, 100 * MB), async (t) => {
  const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => t.put(`docs/p${i}.bin`, 2 * MB)));
  const st = tally(rs.map((r) => r.status));
  check("6 parallel 2 MB PUTs under 8 MB: exactly 4 succeed, 2 refused", st[200] === 4 && st[507] === 2, JSON.stringify(st));
  const u = await t.usage("alice");
  check("usage = 8 MB, never above quota", u.me.bytes === 8 * MB && u.me.pending === 0, JSON.stringify(u.me));
  await counterMatchesTruth(t, "race-user");
});
await group("race-site", Q(100 * MB, 7 * MB), async (t) => {
  const rs = await Promise.all([0, 1, 2, 3].flatMap((i) => [t.put(`docs/a${i}.bin`, 1 * MB, "alice"), t.put(`docs/b${i}.bin`, 1 * MB, "bob")]));
  const st = tally(rs.map((r) => r.status));
  check("8 parallel 1 MB PUTs from two users under a 7 MB site ceiling: exactly 7 succeed", st[200] === 7 && st[507] === 1, JSON.stringify(st));
  const tr = await t.truth();
  check("R2 holds ≤ ceiling", tr.bytes <= 7 * MB, String(tr.bytes));
});
await group("race-last-bytes", Q(8 * MB, 100 * MB), async (t) => {
  await t.put("docs/base.bin", 8 * MB - 100);
  const rs = await Promise.all(Array.from({ length: 5 }, (_, i) => t.put(`docs/l${i}.bin`, 60)));
  const st = tally(rs.map((r) => r.status));
  check("5 parallel 60 B writes racing for the last 100 B: exactly 1 succeeds", st[200] === 1 && st[507] === 4, JSON.stringify(st));
});

// ───────────────────────── 6. multipart
const PART = 5 * 1024 * 1024;
const mpCreate = (path, who = "alice", headers = {}) => (t) => t.f("/api/write/items/" + path + "?uploads", { method: "POST", headers }, who);
const mpPart = (t, path, id, n, size, who = "alice") => t.f(`/api/write/items/${path}?uploadId=${id}&partNumber=${n}`, { method: "PUT", body: t.buf(size), headers: { "Content-Length": String(size) } }, who);
const mpDone = (t, path, id, parts, who = "alice") => t.f(`/api/write/items/${path}?uploadId=${id}`, { method: "POST", body: JSON.stringify({ parts }) }, who);
await group("multipart", Q(12 * MB, 100 * MB), async (t) => {
  // declared size over quota → refused at create, before any part
  let r = await mpCreate("docs/big.bin", "alice", { "fd-size": String(13 * MB) })(t);
  let b = await j(r);
  check("create with fd-size over quota → 507 before first part", r.status === 507 && b.code === "quota_exceeded", `${r.status} ${JSON.stringify(b)}`);
  check("no leaked reservation after refused create", (await t.activeRes()).length === 0);
  // happy path with fd-size
  const total = PART + 1000;
  r = await mpCreate("docs/ok.bin", "alice", { "fd-size": String(total) })(t);
  check("create within quota → 200", r.status === 200, String(r.status));
  const { uploadId } = await j(r);
  let u = await t.usage("alice");
  check("pending shows the reserved bytes during upload", u.me.pending === total, JSON.stringify(u.me));
  const p1 = await mpPart(t, "docs/ok.bin", uploadId, 1, PART);
  const p2 = await mpPart(t, "docs/ok.bin", uploadId, 2, 1000);
  check("parts accepted within reservation", p1.status === 200 && p2.status === 200, `${p1.status} ${p2.status}`);
  r = await mpDone(t, "docs/ok.bin", uploadId, [{ partNumber: 1, etag: p1.headers.get("etag") }, { partNumber: 2, etag: p2.headers.get("etag") }]);
  check("complete → 200", r.status === 200, String(r.status));
  u = await t.usage("alice");
  check("after complete: bytes = total, pending 0", u.me.bytes === total && u.me.pending === 0, JSON.stringify(u.me));
  await counterMatchesTruth(t, "multipart complete");
  check("multipart object stamped with owner", (await t.bucket.head("docs/ok.bin"))?.customMetadata?.["fd-owner"] === "alice");

  // no fd-size (curl / old client): growth per part, refused part aborts the upload
  r = await mpCreate("docs/grow.bin")(t);
  const gid = (await j(r)).uploadId;
  const q1 = await mpPart(t, "docs/grow.bin", gid, 1, PART);   // 5.24 MB, used 5.24+0.001 before → total ~10.5
  check("part 1 within quota → 200", q1.status === 200, String(q1.status));
  const q2 = await mpPart(t, "docs/grow.bin", gid, 2, PART);   // would reach 15.7 MB > 12 MB
  b = await j(q2);
  check("part that would exceed quota → 507", q2.status === 507 && b.code === "quota_exceeded", `${q2.status} ${JSON.stringify(b)}`);
  check("refused part released the reservation", (await t.activeRes()).filter((x) => x.kind === "mp").length === 0);
  const q3 = await mpPart(t, "docs/grow.bin", gid, 3, 10);
  check("upload was aborted server side (later part fails)", q3.status >= 400, String(q3.status));
  check("aborted upload left no object", (await t.bucket.head("docs/grow.bin")) === null);
  await counterMatchesTruth(t, "after aborted multipart");
});
await group("multipart-abandon", Q(12 * MB, 100 * MB), async (t) => {
  let r = await mpCreate("docs/ab.bin", "alice", { "fd-size": String(6 * MB) })(t);
  const id = (await j(r)).uploadId;
  await mpPart(t, "docs/ab.bin", id, 1, PART);
  let u = await t.usage("alice");
  check("abandoned upload holds quota while live", u.me.pending === 6 * MB);
  r = await t.put("docs/other.bin", 7 * MB);
  check("live reservation counts against the quota (6+7 > 12) → 507", r.status === 507, String(r.status));
  // abandon: expire the reservation
  await t.db.prepare("UPDATE usage_reservations SET expires = ?1 WHERE id = ?2").bind(now() - 10, "mp:" + id).run();
  u = await t.usage("alice");
  check("expired reservation no longer counts", u.me.pending === 0, JSON.stringify(u.me));
  r = await t.put("docs/other.bin", 7 * MB);
  check("quota is available again after expiry → 200", r.status === 200, String(r.status));
  const sw = await j(await t.admin({ action: "sweep" }));
  check("admin sweep aborts the abandoned upload", sw.aborted === 1, JSON.stringify(sw));
  const late = await mpPart(t, "docs/ab.bin", id, 2, 100);
  check("after sweep the upload is really aborted in R2", late.status >= 400, String(late.status));
  check("sweep removed the reservation row", (await t.db.prepare("SELECT COUNT(*) c FROM usage_reservations WHERE id=?1").bind("mp:" + id).first()).c === 0);
  // client-side abort via DELETE ?uploadId
  r = await mpCreate("docs/ab2.bin", "alice", { "fd-size": String(2 * MB) })(t);
  const id2 = (await j(r)).uploadId;
  check("second upload reserved", (await t.activeRes()).some((x) => x.id === "mp:" + id2));
  r = await t.f(`/api/write/items/docs/ab2.bin?uploadId=${id2}`, { method: "DELETE" }, "alice");
  check("DELETE ?uploadId → 204 and reservation released", r.status === 204 && !(await t.activeRes()).some((x) => x.id === "mp:" + id2), String(r.status));
  check("abandoned/aborted uploads never reached the counters", (await t.counters()).site.bytes === 7 * MB);
});

// ───────────────────────── 7. offline fetch
await group("fetch", Q(8 * MB, 100 * MB), async (t) => {
  const fetchReq = (path, dir = "docs/", who = "alice") => t.f("/api/write/fetch", { method: "POST", body: JSON.stringify({ url: "https://files.example.org" + path, dir }) }, who);
  let r = await fetchReq("/sized/" + 3 * MB);
  check("fetch 3 MB within quota → 200", r.status === 200, `${r.status} ${(await r.clone().text()).slice(0, 120)}`);
  await counterMatchesTruth(t, "after fetch");
  t.upstream.pulled = 0;
  r = await fetchReq("/sized/" + 200 * MB);
  const pulledAtRefusal = t.upstream.pulled;
  let b = await j(r);
  check("fetch declaring 200 MB over quota → 507", r.status === 507 && b.code === "quota_exceeded", `${r.status} ${JSON.stringify(b).slice(0, 160)}`);
  check("body not downloaded: <10% of 200 MB pulled when the 507 came back", pulledAtRefusal < 20 * MB, `pulled=${pulledAtRefusal}`);
  t.upstream.pulled = 0;
  r = await fetchReq("/chunked/" + 6 * MB);
  check("unknown length 6 MB (3+6 > 8) → 507 after buffering", r.status === 507, String(r.status));
  check("unknown-length refusal left no object", (await t.truth()).files === 1);
  r = await fetchReq("/chunked/" + 2 * MB);
  check("unknown length 2 MB within quota → 200", r.status === 200, String(r.status));
  const before = await t.counters();
  let brokenStatus = "connection-reset";
  try { brokenStatus = (await fetchReq("/broken/" + 3 * MB)).status; } catch {}   // the mock kills the upstream socket mid-body
  check("upstream dies mid-download → 502 (not success, not a quota refusal)", brokenStatus === 502, String(brokenStatus));
  const after = await t.counters();
  check("partial download left no counters, no object, no reservation", after.site.bytes === before.site.bytes && (await t.truth()).files === 2 && (await t.activeRes()).length === 0, JSON.stringify(after.site));
  await counterMatchesTruth(t, "fetch end");
});

// ───────────────────────── 8. DAV
await group("dav", Q(8 * MB, 100 * MB), async (t) => {
  let r = await t.dput("docs/a.bin", 5 * MB);
  check("DAV PUT 5 MB → 201/204", [201, 204].includes(r.status), String(r.status));
  r = await t.dput("docs/b.bin", 4 * MB);
  check("DAV PUT over quota → 507", r.status === 507, `${r.status} ${(await r.clone().text()).slice(0, 80)}`);
  check("refused DAV PUT wrote nothing", (await t.bucket.head("docs/b.bin")) === null);
  // chunked body (no Content-Length)
  r = await t.f("/dav/docs/c.bin", { method: "PUT", body: new ReadableStream({ start(c) { c.enqueue(t.buf(4 * MB)); c.close(); } }), duplex: "half" }, "alice");
  check("DAV chunked PUT over quota → 507 (after buffering)", r.status === 507, String(r.status));
  r = await t.f("/dav/docs/c.bin", { method: "PUT", body: new ReadableStream({ start(c) { c.enqueue(t.buf(1 * MB)); c.close(); } }), duplex: "half" }, "alice");
  check("DAV chunked PUT within quota → 201/204", [201, 204].includes(r.status), String(r.status));
  // overwrite net
  r = await t.dput("docs/a.bin", 6 * MB);
  check("DAV overwrite 5→6 MB at 6/8 MB used → ok (net +1)", [201, 204].includes(r.status), String(r.status));
  r = await t.dput("docs/a.bin", 8 * MB);
  check("DAV overwrite 6→8 MB (net +2 > 1 left) → 507", r.status === 507, String(r.status));
  // COPY: net new bytes charged to copier
  const dest = (p) => ({ headers: { Destination: "http://t.test/dav/" + p } });
  r = await t.dav("COPY", "docs/a.bin", dest("docs/a-copy.bin"));
  check("DAV COPY 6 MB with 1 MB left → 507", r.status === 507, String(r.status));
  check("refused COPY created no destination", (await t.bucket.head("docs/a-copy.bin")) === null);
  r = await t.dav("COPY", "docs/c.bin", dest("docs/c-copy.bin"));
  check("DAV COPY 1 MB with 1 MB left → 201", r.status === 201, String(r.status));
  await counterMatchesTruth(t, "after copy");
  // COPY by another user: charged to the copier, source owner unchanged
  r = await t.dav("COPY", "docs/c.bin", dest("docs/c-bob.bin"), "bob");
  const ub = await t.usage("bob");
  check("COPY by bob is charged to bob, not alice", r.status === 201 && ub.me.bytes === 1 * MB, `${r.status} ${JSON.stringify(ub.me)}`);
  // MOVE keeps owner and needs no quota
  r = await t.dav("MOVE", "docs/a.bin", dest("docs/moved.bin"), "alice");
  check("DAV MOVE at quota allowed (no new bytes)", [201, 204].includes(r.status), String(r.status));
  const ua = await t.usage("alice");
  check("MOVE preserved ownership and total (alice 6+1+1 = 8 MB)", ua.me.bytes === 8 * MB, JSON.stringify(ua.me));
  await counterMatchesTruth(t, "after move");
  // MOVE by another user keeps original owner
  r = await t.dav("MOVE", "docs/moved.bin", dest("docs/moved-by-bob.bin"), "bob");
  const ua2 = await t.usage("alice");
  check("MOVE by bob keeps alice as owner", ua2.me.bytes === 8 * MB, JSON.stringify(ua2.me));
  // delete frees quota
  r = await t.dav("DELETE", "docs/moved-by-bob.bin");
  const ua3 = await t.usage("alice");
  check("DAV DELETE frees quota (alice 8 → 2 MB)", ua3.me.bytes === 2 * MB, JSON.stringify(ua3.me));
  // directory delete
  await t.dput("docs/dir/x1.bin", 1 * MB); await t.dput("docs/dir/x2.bin", 1 * MB);
  const mid = (await t.usage("alice")).me.bytes;
  r = await t.dav("DELETE", "docs/dir/");
  const ua4 = await t.usage("alice");
  check("DAV directory DELETE frees every file", ua4.me.bytes === mid - 2 * MB, `${mid} → ${ua4.me.bytes}`);
  await counterMatchesTruth(t, "dav end");
  // regressions that must keep their decided behaviour
  r = await t.dav("LOCK", "docs/c.bin", { body: "<x/>" });
  check("regression: DAV LOCK still 405", r.status === 405, String(r.status));
  r = await t.dput("docs/.DS_Store", 10);
  check("regression: .DS_Store PUT still 403", r.status === 403, String(r.status));
  r = await t.dav("PROPFIND", "docs/", { headers: { Depth: "1" } }, null);
  check("regression: anonymous PROPFIND still 401", r.status === 401, String(r.status));
});

// ───────────────────────── 9. UI copy / move (single PUT with x-amz-copy-source)
await group("ui-copy", Q(8 * MB, 100 * MB), async (t) => {
  await t.put("docs/a.bin", 5 * MB);
  let r = await t.f("/api/write/items/docs/copy.bin", { method: "PUT", headers: { "x-amz-copy-source": "docs/a.bin", "Content-Length": "0" } }, "alice");
  check("UI copy 5 MB with 3 MB left → 507", r.status === 507, String(r.status));
  await t.put("docs/s.bin", 2 * MB);
  r = await t.f("/api/write/items/docs/s-copy.bin", { method: "PUT", headers: { "x-amz-copy-source": "docs/s.bin", "Content-Length": "0" } }, "alice");
  check("UI copy 2 MB with 1 MB left → 507 (size comes from the source, not Content-Length)", r.status === 507, String(r.status));
  r = await t.f("/api/write/items/docs/s-copy.bin", { method: "PUT", headers: { "x-amz-copy-source": "docs/s.bin", "Content-Length": "0" } }, "bob");
  const ub = await t.usage("bob");
  check("UI copy by bob within bob's quota → 200, charged to bob", r.status === 200 && ub.me.bytes === 2 * MB, `${r.status} ${JSON.stringify(ub.me)}`);
  await counterMatchesTruth(t, "ui-copy");
});

// ───────────────────────── 10. thumbnails
await group("thumbnails", Q(8 * MB, 100 * MB), async (t) => {
  const mk = async (n, fill) => {
    const bytes = new Uint8Array(n).fill(fill);
    const d = Buffer.from(await crypto.subtle.digest("SHA-1", bytes)).toString("hex");
    return { bytes, digest: d, key: "_$flaredrive$/thumbnails/" + d + ".png" };
  };
  const upT = (th, who = "alice") => t.f("/api/write/items/" + th.key, { method: "PUT", body: th.bytes, headers: { "Content-Length": String(th.bytes.length), "Content-Type": "image/png" } }, who);
  const T1 = await mk(1000, 1), T2 = await mk(1000, 2), T3 = await mk(300, 3);
  let r = await upT(T1);
  check("thumbnail upload → 200", r.status === 200, `${r.status}`);
  let u = await t.usage("alice");
  check("thumbnail charged to its creator", u.me.bytes === 1000 && u.me.files === 1, JSON.stringify(u.me));
  const ur = await t.usage("root");
  check("thumbnail counts in the site total and under top '_$flaredrive$'", ur.site.bytes === 1000 && ur.tops.some((x) => x.name === "_$flaredrive$" && x.bytes === 1000), JSON.stringify(ur.tops));
  check("thumbnail top is not listed to a non-admin", !(await t.usage("alice")).dirs.some((d) => d.name === "_$flaredrive$"));
  r = await upT(T1);
  check("same thumbnail again is idempotent and not double counted", r.status === 200 && (await t.usage("alice")).me.bytes === 1000);
  await t.admin({ action: "quota", owner: "alice", bytes: 1500 });
  r = await upT(T2);
  check("thumbnail over quota → 507 (cannot bypass the quota with thumbnails)", r.status === 507, String(r.status));
  check("refused thumbnail not stored", (await t.bucket.head(T2.key)) === null);
  await t.admin({ action: "quota", owner: "alice", bytes: 8 * MB });
  await upT(T3);
  await t.put("docs/pic.png", 2000, "alice", { "fd-thumbnail": T1.digest });
  await t.put("docs/pic3.png", 100, "alice", { "fd-thumbnail": T3.digest });
  const mid = (await t.usage("alice")).me.bytes;
  r = await t.del("docs/pic3.png");
  const after = (await t.usage("alice")).me.bytes;
  check("deleting a file also releases its unreferenced thumbnail (100 + 300)", after === mid - 400, `${mid} → ${after}`);
  check("thumbnail object really removed", (await t.bucket.head(T3.key)) === null);
  check("thumbnail still referenced by pic.png is kept", (await t.bucket.head(T1.key)) !== null);
  const c = await t.counters(), tr = await t.truth();
  check("counters == R2 (files) + remaining thumbnail 1000", c.site.bytes === tr.bytes + 1000, `${c.site.bytes} vs ${tr.bytes}`);
});

// ───────────────────────── 11. visibility: no size/count leakage
await group("visibility", Q(8 * MB, 100 * MB), async (t) => {
  await t.put("docs/pub.bin", 1000, "alice");
  await t.put("docs/sub/in.bin", 2000, "alice");
  await t.put("secret/hr.bin", 5000, "alice");
  await t.put("secret/more.bin", 7000, "bob");
  const uc = await t.usage("carol");   // perms docs/
  check("carol (docs/) sees only 'docs' with its real size", uc.dirs?.length === 1 && uc.dirs[0].name === "docs" && uc.dirs[0].bytes === 3000 && uc.dirs[0].files === 2, JSON.stringify(uc.dirs));
  check("carol sees no site total / owners / tops", !uc.site && !uc.owners && !uc.tops && !uc.meta);
  check("carol's usage text never mentions 'secret'", !JSON.stringify(uc).includes("secret"));
  check("carol sees her own usage (0)", uc.me.bytes === 0);
  const ud = await t.usage("dina");    // perms docs/sub/ (D1 user)
  check("dina (docs/sub/ only) cannot see the 'docs' total that includes other subdirs", ud.dirs?.length === 0 && !JSON.stringify(ud).includes("docs"), JSON.stringify(ud));
  const ua = await t.usage("alice");   // *
  check("alice (*) sees secret = 12000/2", ua.dirs.find((d) => d.name === "secret")?.bytes === 12000 && ua.dirs.find((d) => d.name === "secret")?.files === 2, JSON.stringify(ua.dirs));
  check("alice (non-admin) gets no site/owners", !ua.site && !ua.owners);
  const ur = await t.usage("root");
  check("admin gets site + owners + tops (aggregate numbers only)", ur.site?.bytes === 15000 && ur.owners?.length >= 2 && ur.tops?.length === 2, JSON.stringify(ur.site));
  check("admin response has no file names", !JSON.stringify(ur).includes("hr.bin") && !JSON.stringify(ur).includes("pub.bin"));
  // the admin's dir list is limited by ITS file permissions (root has "*"); a restricted admin would see fewer
  await t.f("/__seed", { method: "POST", body: JSON.stringify({ username: "adm2", password: "pw", permissions: "docs/", isAdmin: true }) }, null);
  const adm2 = await (await t.f("/api/usage", { headers: { Authorization: "Basic " + Buffer.from("adm2:pw").toString("base64") } }, null)).json();
  check("admin without file access to 'secret' still has no bypass in `dirs`", adm2.dirs?.length === 1 && adm2.dirs[0].name === "docs", JSON.stringify(adm2.dirs));
  // fd-owner never leaks into directory listings
  const lst = await t.f("/api/children/docs/", {}, "alice");
  const txt = await lst.text();
  check("children listing works and hides fd-owner stamp", lst.status === 200 && txt.includes("pub.bin") && !txt.includes("fd-owner"), `${lst.status}`);
  const anon = await t.f("/api/usage", {}, null);
  check("anonymous → 401", anon.status === 401);
  const csrf = await t.f("/api/usage", { method: "POST", body: JSON.stringify({ action: "sweep" }), headers: { Origin: "https://evil.example" } }, "root");
  check("cross-origin admin POST rejected", csrf.status === 403 || csrf.status === 400, String(csrf.status));
});

// ───────────────────────── 12. failure modes
await group("fail-open", Q(8 * MB, 100 * MB), async (t) => {
  await t.put("docs/seed.bin", 1000);
  const r = await t.put("docs/x.bin", 3 * MB, "alice", { "x-test-hook": "brokenusage" });
  check("accounting store down + default (fail-open): write succeeds", r.status === 200, String(r.status));
  check("object really written", (await t.bucket.head("docs/x.bin")) !== null);
  const rc = await t.admin({ action: "reconcile", repair: true });
  const o = await j(rc);
  await counterMatchesTruth(t, "after recovery reconcile");
  const d = await t.dput("docs/y.bin", 1000, "alice", { "x-test-hook": "brokenusage" });
  check("DAV PUT fail-open too", [201, 204].includes(d.status), String(d.status));
});
await group("fail-closed", Q(8 * MB, 100 * MB, { QUOTA_FAIL_CLOSED: "true" }), async (t) => {
  await t.put("docs/seed.bin", 1000);
  let r = await t.put("docs/x.bin", 1000, "alice", { "x-test-hook": "brokenusage" });
  check("QUOTA_FAIL_CLOSED + accounting down: web PUT → 503", r.status === 503, String(r.status));
  check("nothing written when failing closed", (await t.bucket.head("docs/x.bin")) === null);
  r = await t.dput("docs/y.bin", 1000, "alice", { "x-test-hook": "brokenusage" });
  check("fail-closed DAV PUT → 503", r.status === 503, String(r.status));
  r = await t.put("docs/x.bin", 1000, "alice");
  check("store healthy again → 200", r.status === 200);
});
await group("no-db", Q(8 * MB, 100 * MB), async (t) => {
  const r = await t.put("docs/x.bin", 20 * MB, "alice", { "x-test-hook": "nodb" });
  check("no D1 binding: accounting disabled, writes still work (no quota)", r.status === 200, String(r.status));
  const u = await t.f("/api/usage", { headers: { "x-test-hook": "nodb" } }, "alice");
  const b = await j(u);
  check("/api/usage reports enabled:false without D1", b.enabled === false, JSON.stringify(b));
});

summary();
