// Test-only router around the REAL handlers (not part of the patch).
import * as dav from "@/functions/dav/[[path]]";
import * as items from "@/functions/api/write/items/[[path]]";
import * as fetchApi from "@/functions/api/write/fetch";
import * as usage from "@/functions/api/usage";
import * as children from "@/functions/api/children/[[path]]";
import * as d1auth from "@/utils/d1auth";

// fault injection for R2: failput=<key>; putdelay=<ms>; deldelay=<ms>; abortfail
let atBarrier = 0; // putbarrier=N: hold puts until N of them are waiting
const ops = { list: 0, head: 0 }; // R2 operations seen while a hook (e.g. "count") is set
function wrapBucket(b: any, hooks: string[]) {
  const val = (n: string) => hooks.find((h) => h.startsWith(n + "="))?.slice(n.length + 1);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  return {
    head: (...a: any[]) => { ops.head++; return b.head(...a); }, get: (...a: any[]) => b.get(...a),
    list: async (...a: any[]) => {
      ops.list++;
      const page = await b.list(...a);
      if (val("listdelay")) await sleep(Number(val("listdelay"))); // the page is already stale when it arrives
      return page;
    },
    createMultipartUpload: (...a: any[]) => b.createMultipartUpload(...a),
    resumeMultipartUpload: (k: string, id: string) => {
      const mp = b.resumeMultipartUpload(k, id);
      return {
        uploadPart: (...a: any[]) => mp.uploadPart(...a), complete: (...a: any[]) => mp.complete(...a),
        abort: () => (hooks.includes("abortfail") ? Promise.reject(new Error("internal error")) : mp.abort()),
      };
    },
    put: async (k: string, v: any, o?: any) => {
      if (val("failput") === k) throw new Error("injected put failure");
      if (val("latefail") === k) { await sleep(1500); throw new Error("injected late put failure"); }
      if (val("putbarrier")) {
        const n = Number(val("putbarrier"));
        atBarrier++;
        for (let i = 0; i < 500 && atBarrier % n !== 0; i++) await sleep(20);
      }
      if (val("putdelay")) await sleep(Number(val("putdelay")));
      return b.put(k, v, o);
    },
    delete: async (k: any) => { if (val("deldelay")) await sleep(Number(val("deldelay"))); return b.delete(k); },
  };
}
function wrapEnv(env: any, req: Request) {
  const hook = req.headers.get("x-test-hook") || "";
  const hooks = hook.split(";");
  const bm = /^budget=(\d+)$/.exec(hook);
  if (bm) {
    let left = Number(bm[1]);
    const tick = () => { if (--left < 0) throw new Error("Too many subrequests."); };
    const B = env.BUCKET, D = env.DB;
    const bucket = new Proxy(B, { get: (t: any, k: any) => k === "resumeMultipartUpload" ? t[k].bind(t) : (...a: any[]) => { tick(); return t[k](...a); } });
    const wrap = (s: any): any => ({ _s: s, bind: (...a: any[]) => wrap(s.bind(...a)), run: async () => { tick(); return s.run(); }, all: async () => { tick(); return s.all(); }, first: async (...a: any[]) => { tick(); return s.first(...a); } });
    const db = { prepare: (q: string) => wrap(D.prepare(q)), batch: async (l: any[]) => { tick(); return D.batch(l.map((x) => x._s)); } };
    return { ...env, BUCKET: bucket, DB: db };
  }
  return new Proxy(env, {
    get(t, k: any) {
      if (k === "BUCKET" && hook) return wrapBucket(t.BUCKET, hooks);
      if (k !== "DB") return t[k];
      if (hook === "nodb") return undefined;
      const df = hooks.find((h) => h.startsWith("dbfail="));
      if (df) { // fail only the D1 statements that match
        const re = new RegExp(df.slice(7));
        return {
          prepare(sql: string) { if (re.test(sql)) throw new Error("injected D1 failure"); return t.DB.prepare(sql); },
          batch(s: any) { return t.DB.batch(s); },
        };
      }
      if (hook === "brokenusage") {
        const bad = (sql: string) => /usage_/.test(sql);
        return {
          prepare(sql: string) { if (bad(sql)) throw new Error("D1 usage tables are down"); return t.DB.prepare(sql); },
          batch(s: any) { return t.DB.batch(s); },
        };
      }
      return t.DB;
    },
  });
}
export default {
  async fetch(request: Request, env: any, ctx: any) {
    const forced = request.headers.get("x-test-cl"); // present a chosen Content-Length to the handler
    if (forced !== null) {
      const h = new Headers(request.headers);
      h.set("content-length", forced);
      const real = request;
      request = new Proxy(real, { get: (t: any, k) => (k === "headers" ? h : typeof t[k] === "function" ? t[k].bind(t) : t[k]) });
    }
    if (new URL(request.url).pathname === "/__ops") {
      const seen = { ...ops }; ops.list = 0; ops.head = 0;
      return Response.json(seen);
    }
    const url = new URL(request.url);
    const segs = url.pathname.split("/").filter(Boolean);
    const mk = (path: string[]) => ({ request, env: wrapEnv(env, request), params: { path }, waitUntil: (p: any) => ctx.waitUntil(p), data: {} });
    try {
      if (url.pathname === "/__seed") {
        const b: any = await request.json();
        await d1auth.createD1User({ request, env }, b);
        return new Response("ok");
      }
      if (segs[0] === "dav") return await dav.onRequest(mk(segs.slice(1).map(decodeURIComponent)));
      if (segs[0] === "api" && segs[1] === "usage") {
        const fn = request.method === "POST" ? usage.onRequestPost : usage.onRequestGet;
        return await fn(mk([]));
      }
      if (segs[0] === "api" && segs[1] === "write" && segs[2] === "fetch") return await fetchApi.onRequestPost(mk([]));
      if (segs[0] === "api" && segs[1] === "children") return await children.onRequestGet(mk(segs.slice(2).map(decodeURIComponent)));
      if (segs[0] === "api" && segs[1] === "write" && segs[2] === "items") {
        const c = mk(segs.slice(3).map(decodeURIComponent));
        const fn = ({ POST: items.onRequestPost, PUT: items.onRequestPut, DELETE: items.onRequestDelete, HEAD: items.onRequestHead } as any)[request.method.toUpperCase()];
        return await fn(c);
      }
      return new Response("no route", { status: 404 });
    } catch (e: any) { return new Response("THROWN: " + (e?.message || e), { status: 500 }); }
  },
};
