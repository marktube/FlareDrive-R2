import { Miniflare } from "miniflare";
import fs from "node:fs";
export const USERS_SQL = fs.readFileSync(new URL("../../migrations/0001_create_users.sql", import.meta.url), "utf8");
export const MB = 1_000_000;
// the mock upstream deliberately errors mid-stream; miniflare surfaces that as an uncaught exception in this (node) process
process.on("uncaughtException", (e) => { if (!/upstream died/.test(String(e?.message))) { console.error(e); process.exit(2); } });
export async function boot(bundle, extra = {}) {
  const upstream = { pulled: 0, hits: 0 };
  const mf = new Miniflare({
    modules: true, scriptPath: new URL(bundle, import.meta.url).pathname, modulesRoot: new URL(".", import.meta.url).pathname,
    compatibilityDate: "2024-09-01",
    r2Buckets: ["BUCKET"], d1Databases: ["DB"],
    bindings: { "alice:secret": "*", "bob:pw": "*", "carol:pw": "docs/", ...extra },
    // Mock upstream for offline-fetch: /sized/<n> (Content-Length), /chunked/<n> (no length), /broken/<n> (declares n, errors midway)
    outboundService: async (req) => {
      const u = new URL(req.url); upstream.hits++;
      const m = /^\/(sized|chunked|broken)\/(\d+)$/.exec(u.pathname);
      if (!m) return new Response("nf", { status: 404 });
      const n = Number(m[2]); const CH = 64 * 1024; let sent = 0;
      const stream = new ReadableStream({
        async pull(c) {
          if (n >= 50_000_000) await new Promise((r) => setTimeout(r, 3)); // big bodies are slow: lets tests tell "refused up front" from "downloaded then refused"
          if (sent >= n) return c.close();
          if (m[1] === "broken" && sent >= n / 4) return c.close(); // short body vs declared Content-Length
          const k = Math.min(CH, n - sent); sent += k; upstream.pulled += k; c.enqueue(new Uint8Array(k).fill(7));
        },
      });
      const headers = { "Content-Type": "application/octet-stream" };
      if (m[1] !== "chunked") headers["Content-Length"] = String(n);
      return new Response(stream, { headers });
    },
  });
  const db = await mf.getD1Database("DB");
  for (const stmt of USERS_SQL.split(";").map((s) => s.replace(/--.*$/gm, "").trim()).filter(Boolean)) await db.prepare(stmt).run();
  const bucket = await mf.getR2Bucket("BUCKET");
  const basic = (u, p) => "Basic " + Buffer.from(`${u}:${p}`).toString("base64");
  const AUTH = { alice: basic("alice", "secret"), bob: basic("bob", "pw"), carol: basic("carol", "pw"), root: basic("root", "pw"), dina: basic("dina", "pw") };
  const f = (path, init = {}, who = "alice") => mf.dispatchFetch("http://t.test" + path, { redirect: "manual", ...init, headers: { "CF-Connecting-IP": "1.2.3.4", ...(who ? { Authorization: AUTH[who] } : {}), ...(init.headers || {}) } });
  const seed = (b) => f("/__seed", { method: "POST", body: JSON.stringify(b) }, null);
  await seed({ username: "root", password: "pw", permissions: "*", isAdmin: true });
  await seed({ username: "dina", password: "pw", permissions: "docs/sub/" });
  const buf = (n) => new Uint8Array(n).fill(65);
  // web UI single PUT
  const put = (path, n, who = "alice", headers = {}) => f("/api/write/items/" + path, { method: "PUT", body: buf(n), headers: { "Content-Length": String(n), ...headers } }, who);
  const del = (path, who = "alice") => f("/api/write/items/" + path, { method: "DELETE" }, who);
  const dput = (path, n, who = "alice", headers = {}) => f("/dav/" + path, { method: "PUT", body: buf(n), headers: { "Content-Length": String(n), ...headers } }, who);
  const dav = (method, path, init = {}, who = "alice") => f("/dav/" + path, { method, ...init }, who);
  const usage = async (who = "alice") => (await f("/api/usage", {}, who)).json();
  const admin = (body) => f("/api/usage", { method: "POST", body: JSON.stringify(body) }, "root");
  const counters = async () => {
    const rows = (await db.prepare("SELECT scope,k,bytes,files FROM usage_counters").all()).results;
    const m = { owner: {}, top: {}, site: { bytes: 0, files: 0 } };
    for (const r of rows) r.scope === "site" ? (m.site = { bytes: r.bytes, files: r.files }) : (m[r.scope][r.k] = { bytes: r.bytes, files: r.files });
    return m;
  };
  const activeRes = async () => (await db.prepare("SELECT * FROM usage_reservations WHERE expires > ?").bind(Math.floor(Date.now() / 1000)).all()).results;
  // ground truth from R2 itself (tracked objects only: not internal, not folder markers)
  const truth = async () => {
    let bytes = 0, files = 0; const owner = {}; let cursor;
    for (;;) {
      const l = await bucket.list({ cursor, include: ["customMetadata"] });
      for (const o of l.objects) {
        if (o.key.startsWith("_$flaredrive$/") || o.key.endsWith("_$folder$")) continue;
        bytes += o.size; files++;
        const w = o.customMetadata?.["fd-owner"] ?? "";
        owner[w] = owner[w] || { bytes: 0, files: 0 }; owner[w].bytes += o.size; owner[w].files++;
      }
      if (!l.truncated) break; cursor = l.cursor;
    }
    return { bytes, files, owner };
  };
  return { mf, db, bucket, f, put, del, dput, dav, usage, admin, counters, activeRes, truth, upstream, buf, AUTH, dispose: () => mf.dispose() };
}
let pass = 0, fail = 0;
export function check(name, cond, detail = "") { (cond ? pass++ : fail++); console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`); }
export function summary() { console.log(`\n${pass} passed, ${fail} failed`); process.exitCode = fail ? 1 : 0; }
export const tally = (a) => a.reduce((m, x) => ((m[x] = (m[x] || 0) + 1), m), {});
