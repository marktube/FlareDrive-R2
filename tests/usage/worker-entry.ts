// Test-only router around the REAL handlers (not part of the patch).
import * as dav from "@/functions/dav/[[path]]";
import * as items from "@/functions/api/write/items/[[path]]";
import * as fetchApi from "@/functions/api/write/fetch";
import * as usage from "@/functions/api/usage";
import * as children from "@/functions/api/children/[[path]]";
import * as d1auth from "@/utils/d1auth";

function wrapEnv(env: any, req: Request) {
  const hook = req.headers.get("x-test-hook") || "";
  return new Proxy(env, {
    get(t, k: any) {
      if (k !== "DB") return t[k];
      if (hook === "nodb") return undefined;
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
