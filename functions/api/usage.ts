// 用量统计与配额管理：GET /api/usage、POST /api/usage（管理员）。
//
// 可见性规则（不绕过目录权限）：
//   - 任何已登录账户：自己的用量/配额；以及自己对整个目录都有读权限的顶层目录的
//     字节数和文件数（这些目录本来就能列出来，数字不泄露任何东西）。只对某个
//     子目录有权限的账户看不到该顶层目录的合计（合计里有别的子目录的文件）。
//   - 管理员（D1 is_admin）：另外看到全站合计、每个账户、每个顶层目录、对账状态。
//     这只是统计数字，不含文件名，也不赋予任何文件读写权限。
//   - 未登录：401。

import { getBucket } from "@/utils/bucket";
import { getRequestUser, userCanRead } from "@/utils/auth";
import { isCrossOriginRequest, crossOriginRejectedResponse } from "@/utils/csrf";
import {
  FREE_TIER_BYTES, accounting, ensureUsageTables, quotaConfig, readCounters, readMeta, pendingByOwner,
  quotaFor, reconcile, sweepMultipart, usageDb,
} from "@/utils/usage";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export async function onRequestGet(context) {
  const user = await getRequestUser(context);
  if (!user) return json({ error: "需要登录" }, 401);
  const db = usageDb(context.env);
  if (!db) return json({ enabled: false, message: "未绑定 D1（DB），没有用量统计和配额" });
  const bucket = getBucket(context);
  if (!bucket) return json({ error: "存储桶未配置" }, 500);

  try {
    // 只有管理员的查看会推进回填和清理；普通账户只读，不能借此反复触发扫描和删除
    if (user.isAdmin) await accounting(context.env, bucket, user);
    await ensureUsageTables(db);
    const cfg = quotaConfig(context.env);
    const [counters, meta, pending] = await Promise.all([readCounters(db), readMeta(db), pendingByOwner(db)]);
    const quota = user.isAdmin && cfg.adminExempt ? null : await quotaFor({ db, cfg }, user.username);
    const mine = counters.owner.get(user.username) || { bytes: 0, files: 0 };

    const hasStar = user.permissions.some((p) => p.trim() === "*");
    const dirs = [...counters.top.entries()]
      .filter(([name]) => (name === "" ? hasStar : userCanRead(user, context.env, name + "/")))
      .map(([name, c]) => ({ name, bytes: c.bytes, files: c.files }))
      .sort((x, y) => y.bytes - x.bytes);

    const out: any = {
      enabled: true,
      initialized: meta.ledger_ready === "1",
      me: { owner: user.username, bytes: mine.bytes, files: mine.files, pending: pending.get(user.username) || 0, quota, exempt: user.isAdmin && cfg.adminExempt },
      dirs,
    };

    if (user.isAdmin) {
      const names = new Set<string>([...counters.owner.keys()].filter((k) => k !== ""));
      const admins = new Set<string>();
      try {
        const rows = await db.prepare("SELECT username, is_admin FROM users").all();
        for (const r of (rows.results || []) as any[]) {
          names.add(r.username);
          if (r.is_admin) admins.add(r.username);
        }
      } catch {}
      const owners: any[] = [];
      for (const n of [...names, ""]) {
        const c = counters.owner.get(n) || { bytes: 0, files: 0 };
        if (n === "" && c.files === 0) continue;
        owners.push({ owner: n, bytes: c.bytes, files: c.files, pending: pending.get(n) || 0, quota: n === "" || (admins.has(n) && cfg.adminExempt) ? null : await quotaFor({ db, cfg }, n) });
      }
      owners.sort((x, y) => y.bytes - x.bytes);
      out.site = {
        bytes: counters.site.bytes, files: counters.site.files,
        ceiling: cfg.site, freeTier: FREE_TIER_BYTES, userDefault: cfg.userDefault, adminExempt: cfg.adminExempt,
      };
      out.owners = owners;
      out.tops = [...counters.top.entries()].map(([name, c]) => ({ name, bytes: c.bytes, files: c.files })).sort((x, y) => y.bytes - x.bytes);
      out.meta = { lastReconcile: meta.last_reconcile ? Number(meta.last_reconcile) : null, dirty: !!meta.dirty };
    }
    return json(out);
  } catch (e) {
    console.error("[usage] 统计查询失败：", e);
    return json({ error: "用量统计暂不可用" }, 503);
  }
}

export async function onRequestPost(context) {
  if (isCrossOriginRequest(context)) return crossOriginRejectedResponse();
  const user = await getRequestUser(context);
  if (!user) return json({ error: "需要登录" }, 401);
  if (!user.isAdmin) return json({ error: "需要管理员权限" }, 403);
  const db = usageDb(context.env);
  if (!db) return json({ error: "未绑定 D1（DB）" }, 400);
  const bucket = getBucket(context);
  if (!bucket) return json({ error: "存储桶未配置" }, 500);

  let body: any = {};
  try {
    body = await context.request.json();
  } catch {
    return json({ error: "请求格式错误" }, 400);
  }

  try {
    await ensureUsageTables(db);
    if (body.action === "reconcile") {
      const out = await reconcile(context.env, bucket, db, body.repair === true, typeof body.cursor === "string" ? body.cursor : undefined);
      return json({ ...out, drift: out.drift.slice(0, 200) });
    }
    if (body.action === "quota") {
      const owner = typeof body.owner === "string" ? body.owner.trim() : "";
      if (!owner || owner.length > 64) return json({ error: "账户名无效" }, 400);
      if (body.bytes === null) {
        await db.prepare("DELETE FROM usage_quotas WHERE owner = ?1").bind(owner).run();
      } else if (Number.isInteger(body.bytes) && body.bytes >= 0) {
        await db.prepare("INSERT INTO usage_quotas (owner, bytes) VALUES (?1, ?2) ON CONFLICT(owner) DO UPDATE SET bytes = ?2").bind(owner, body.bytes).run();
      } else {
        return json({ error: "bytes 必须是非负整数或 null（恢复默认）" }, 400);
      }
      return json({ ok: true });
    }
    if (body.action === "sweep") {
      return json({ aborted: await sweepMultipart(bucket, db, context.env, 40) });
    }
    return json({ error: "未知操作" }, 400);
  } catch (e) {
    console.error("[usage] 管理操作失败：", e);
    return json({ error: "操作失败" }, 500);
  }
}
