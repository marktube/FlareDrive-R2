import { notFound, parseBucketPath } from "@/utils/bucket";
import { get_auth_status, getRequestUser, checkPathPermission, isInternalPath, isThumbnailKey, isSafeKey } from "@/utils/auth";
import {
  OWNER_META, accounting, guardedPut, syncKeys, release, refusalResponse, isRefusal, isCounted, publicMeta,
  parseContentLength, capStream, onlyIfFor, mpId, reserveMultipart, addPart, checkComplete, abortAndRelease,
  uploadBinding, isGoneUpload, tagPart, MAX_PART_BYTES,
} from "@/utils/usage";
import { deleteUnreferencedThumbnails } from "@/utils/thumbnails";
import { deleteSharesForKeys, rebindSharesEtag } from "@/utils/shares";
import { rawEtagOf } from "@/utils/etag";
import { pickContentType } from "@/utils/response";
import {isCrossOriginRequest, crossOriginRejectedResponse} from "@/utils/csrf";

// F-f1e9948135：缩略图是按内容摘要命名的共享对象（_$flaredrive$/
// thumbnails/<sha1>.png），任何可写用户都能上传。此前通用 PUT/DELETE
// 不查已有对象，知道摘要（看过缩略图就能算）即可覆盖/删除别人的
// 缩略图（预览投毒）。现在缩略图只允许"创建"：写入字节的 sha1 必须
// 等于 key 里的摘要，且用 onlyIf etagDoesNotMatch "*" 保证不覆盖
// 已有对象；内容相同则幂等成功（重新生成缩略图的流程不受影响）。
// 删除只走删文件时的引用检查清理（deleteUnreferencedThumbnails），
// 通用 DELETE / 分片上传 / fixMetadata 对缩略图 key 一律拒绝。
const THUMBNAIL_MAX_BYTES = 2 * 1024 * 1024; // 144x144 PNG 远小于此

async function readBodyCapped(body: ReadableStream<Uint8Array> | null, cap: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      try { await reader.cancel(); } catch {}
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

async function sha1Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-1", bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function unauthorizedResponse() {
  // 不设置 WWW-Authenticate 头：一是避免弹出浏览器原生登录框，
  // 二是避免浏览器缓存 Basic 凭据后被跨站请求利用（见 utils/csrf.ts 的说明）
  return new Response("没有操作权限", {
    status: 401,
    headers: { "Content-Type": "text/plain" },
  });
}

// L10：路径解码失败（BadPathError，status 400）转成 400 响应；其他错误原样抛出
async function withBadPath(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (e: any) {
    if (e?.status === 400) return new Response("路径无效", { status: 400 });
    throw e;
  }
}

export async function onRequestPostCreateMultipart(context) {
  const [bucket, path] = parseBucketPath(context);
  if (!bucket) return notFound();
  const user = await getRequestUser(context);
  const acct = await accounting(context.env, bucket, user);

  const request: Request = context.request;

  // N6：分片上传的冲突以前只在 complete 时才查（传完整文件才发现撞名）；
  // 建分片的 POST 本来就带 If-None-Match: *（客户端 multipartUpload 把
  // 调用方传的 headers 原样带上），这里先 head 一下，撞了直接 412，
  // 省得传完所有分片才失败。complete 处的检查保留（create 与 complete
  // 之间仍有竞态窗口，complete 是最后一道关）。
  if ((request.headers.get("if-none-match") || "").trim() === "*") {
    const existing = await bucket.head(path);
    if (existing) {
      return new Response(JSON.stringify({ error: "目标文件已存在" }), {
        status: 412,
        headers: { "Content-Type": "application/json" },
      });
    }
  }

  const customMetadata: Record<string, string> = {};
  const thumbnailHeader = request.headers.get("fd-thumbnail");
  if (thumbnailHeader && /^[0-9a-f]{40}$/.test(thumbnailHeader))
    customMetadata.thumbnail = thumbnailHeader;
  if (user) customMetadata[OWNER_META] = user.username;

  const multipartUpload = await bucket.createMultipartUpload(path, {
    httpMetadata: {
      contentType: pickContentType(request.headers.get("content-type"), path),
    },
    customMetadata,
  });

  // 配额：分片上传的额度用 "mp:<uploadId>" 预留。客户端带 fd-size（文件总大小）
  // 时超额在传第一片之前就被拒绝；不带时逐片增量预留（见 onRequestPutMultipart）。
  if (acct && isCounted(path)) {
    const raw = request.headers.get("fd-size") || "";
    const declared = /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : 0;
    const r = await reserveMultipart(acct, multipartUpload.uploadId, path, declared);
    // 登记写不进去（记账库故障，fail-open）的上传之后一律会被归属检查拒绝，这里就不开
    if (isRefusal(r) || !(r as any).id) {
      try { await multipartUpload.abort(); } catch {}
      return isRefusal(r)
        ? refusalResponse(r)
        : new Response("暂时无法登记分片上传，请稍后重试", { status: 503 });
    }
  }

  return new Response(
    JSON.stringify({
      key: multipartUpload.key,
      uploadId: multipartUpload.uploadId,
    })
  );
}

export async function onRequestPostCompleteMultipart(context) {
  const [bucket, path] = parseBucketPath(context);
  if (!bucket) return notFound();

  const request: Request = context.request;
  const url = new URL(request.url);
  const uploadId = new URLSearchParams(url.search).get("uploadId");
  const multipartUpload = await bucket.resumeMultipartUpload(path, uploadId);

  const completeBody: { parts: Array<any> } = await request.json();
  const user = await getRequestUser(context);
  const acct = await accounting(context.env, bucket, user);
  const denied = acct && (await checkBinding(acct, uploadId, path));
  if (denied) return denied;

  // F3：分片完成没有条件写入（R2 的 complete 不支持 onlyIf）。客户端发
  // If-None-Match: * 时，先查目标是否已存在；已存在则中止分片上传并返回
  // 412，拒绝覆盖（best effort，仍有 head 与 complete 之间的竞态窗口，
  // 但比直接覆盖好；单 PUT 走 onlyIf，是严格的）。
  if ((request.headers.get("if-none-match") || "").trim() === "*") {
    const existing = await bucket.head(path);
    if (existing) {
      if (acct) await abortAndRelease(acct, uploadId, path);
      else {
        try { await multipartUpload.abort(); } catch {}
      }
      return new Response(JSON.stringify({ error: "目标文件已存在" }), {
        status: 412,
        headers: { "Content-Type": "application/json" },
      });
    }
  }

  // 配额：完成前按实际要合并的分片总量重新原子检查（预留可能已过期、空间已让给别人）
  if (acct && isCounted(path)) {
    // 归一化后原样交给 R2，保证核对的和合并的是同一份清单
    const list = Array.isArray(completeBody.parts) ? completeBody.parts : [];
    const parts = list.map((p: any) => ({ partNumber: Number(p?.partNumber), etag: String(p?.etag) }));
    if (new Set(parts.map((p) => p.partNumber)).size !== parts.length) return new Response("分片清单里有重复的 partNumber", { status: 400 });
    completeBody.parts = parts;
    const c = await checkComplete(acct, uploadId, path, parts);
    if (isRefusal(c)) {
      if (c.status === 507 || c.status === 409) await abortAndRelease(acct, uploadId, path);
      return refusalResponse(c);
    }
  }
  try {
    const object = await multipartUpload.complete(completeBody.parts);
    if (acct) await syncKeys(bucket, acct.db, [path], [{ id: mpId(uploadId), key: path }]);
    return new Response(null, {
      headers: { etag: object.httpEtag },
    });
  } catch (error: any) {
    if (acct && isGoneUpload(error)) await release(acct, { id: mpId(uploadId), key: path });
    return new Response(error.message, { status: 400 });
  }
}

export async function onRequestPostFixMetadata(context) {
  const [bucket, path] = parseBucketPath(context);
  if (!bucket) return notFound();

  const existing = await bucket.get(path);
  if (!existing) {
    return new Response(JSON.stringify({ error: "文件不存在" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }

  const body: { thumbnail?: string; contentType?: string } = await context.request
    .json()
    .catch(() => ({}));

  const customMetadata: Record<string, string> = { ...(existing.customMetadata || {}) };
  if (typeof body.thumbnail === "string" && /^[0-9a-f]{40}$/.test(body.thumbnail))
    customMetadata.thumbnail = body.thumbnail;

  const contentType = body.contentType || existing.httpMetadata?.contentType;

  // 这是一次 R2 内部的读回写操作（get 之后立刻 put 回同一个 key），
  // 文件本体完全不经过发起请求的浏览器，不需要客户端重新上传整份文件——
  // 对于修复大视频文件缺失的 content-type / 重新生成缩略图这种场景，
  // 比让前端把整份原始视频再上传一遍要高效得多。
  //
  // R3-4：put 带条件 onlyIf: { etagMatches: <get 到的原始 etag> }——get 与 put
  // 之间文件被别人重新上传时 put 返回 null、不写入，不会拿旧内容覆盖新上传
  // （丢失更新）。这里必须用 existing.etag（原始值），不是 httpEtag：R2 条件
  // 参数不认带引号的写法，会直接抛异常（见 utils/etag.ts）。
  const oldEtag = rawEtagOf(existing);
  const obj = await bucket.put(path, existing.body, {
    customMetadata,
    httpMetadata: contentType ? { contentType } : undefined,
    onlyIf: { etagMatches: oldEtag },
  });
  if (!obj) {
    return new Response(JSON.stringify({ error: "文件在处理期间被修改，请重试" }), {
      status: 412,
      headers: { "Content-Type": "application/json" },
    });
  }

  // 重写后 etag 可能换了格式（分片上传的 >100 MB 文件是 <md5>-<N>，单 PUT 重写后
  // 是 <md5>），而分享绑定的是 etag——不改绑的话，这个文件上所有分享都会变成
  // "分享的文件已被替换"。内容没变（条件写入已保证写的就是刚读到的那份），
  // 把绑定旧 etag 的分享改绑到新 etag。改绑失败不影响本次请求（文件已写好），
  // 但会在返回里标出来。
  let sharesRebound = 0;
  let sharesRebindFailed = 0;
  try {
    const r = await rebindSharesEtag(bucket, path, oldEtag, rawEtagOf(obj));
    sharesRebound = r.rebound;
    sharesRebindFailed = r.failed;
  } catch (error) {
    sharesRebindFailed = 1;
    console.error("[shares] 改绑分享 etag 失败：", error);
  }

  const { key, size, uploaded } = obj;
  return new Response(JSON.stringify({ key, size, uploaded, customMetadata: publicMeta(customMetadata), sharesRebound, sharesRebindFailed }), {
    headers: { "Content-Type": "application/json" },
  });
}

export async function onRequestPost(context) {
  // 修复：此前 POST（创建分片上传 / 完成分片上传）完全没有做权限校验，
  // 任何人都可以不登录直接写入任意路径（配合 PUT 分片上传即可绕过认证）。
  if (isCrossOriginRequest(context)) return crossOriginRejectedResponse();
  if (!(await get_auth_status(context))) return unauthorizedResponse();

  // F-f1e9948135：分片上传 / fixMetadata 都能改写已有对象，缩略图 key
  // 不走这两条路（缩略图只允许普通 PUT 创建，见文件头说明）。
  try {
    const [, postPath] = parseBucketPath(context);
    if (postPath && isThumbnailKey(postPath)) {
      return new Response("缩略图不允许此操作", { status: 403 });
    }
  } catch (e: any) {
    if (e?.status === 400) return new Response("路径无效", { status: 400 });
    throw e;
  }

  const url = new URL(context.request.url);
  const searchParams = new URLSearchParams(url.search);

  if (searchParams.has("uploads")) {
    return withBadPath(() => onRequestPostCreateMultipart(context));
  }

  if (searchParams.has("uploadId")) {
    return withBadPath(() => onRequestPostCompleteMultipart(context));
  }

  if (searchParams.has("fixMetadata")) {
    return withBadPath(() => onRequestPostFixMetadata(context));
  }

  return new Response("Method not allowed", { status: 405 });
}

async function checkBinding(acct: any, uploadId: string, path: string): Promise<Response | null> {
  const b = await uploadBinding(acct, uploadId, path);
  if (b === "elsewhere") return new Response("分片上传与账户或目标不符", { status: 403 });
  if (b === "unknown") return new Response("没有这个分片上传的登记（可能已结束），请重新上传", { status: 409 });
  if (b === "error") return new Response("暂时无法核对分片上传归属，请稍后重试", { status: 503 });
  return null;
}

export async function onRequestPutMultipart(context) {
  const [bucket, path] = parseBucketPath(context);
  if (!bucket) return notFound();

  const request: Request = context.request;
  const url = new URL(request.url);

  const uploadId = new URLSearchParams(url.search).get("uploadId");
  const multipartUpload = await bucket.resumeMultipartUpload(path, uploadId);

  const partNumber = parseInt(new URLSearchParams(url.search).get("partNumber") || "", 10);
  const length = parseContentLength(request.headers);
  if (Number.isNaN(length)) return new Response("Content-Length 无效", { status: 400 });
  if (!(partNumber >= 1 && partNumber <= 10000)) return new Response("partNumber 无效", { status: 400 });

  // 配额：这一片的字节必须先在预留里有位置。额度不够：中止整个上传，返回 507。
  const user = await getRequestUser(context);
  const acct = await accounting(context.env, bucket, user);
  if (acct && isCounted(path)) {
    if (length === null) return new Response("需要 Content-Length", { status: 411 });
    const denied = await checkBinding(acct, uploadId, path);
    if (denied) return denied;
    if (length > MAX_PART_BYTES) return new Response("分片超过 5 GiB 上限", { status: 413 });
    const g = await addPart(acct, uploadId, path, partNumber, length);
    if (isRefusal(g)) {
      if (g.status === 507) await abortAndRelease(acct, uploadId, path);
      return refusalResponse(g);
    }
  }

  let uploadedPart;
  try {
    uploadedPart = await multipartUpload.uploadPart(partNumber, length === null ? request.body : capStream(request.body, length));
  } catch (e) {
    // 只有上传本身已经不存在时才释放；其它失败保留预留（已传的分片还占着 R2）
    if (acct && isGoneUpload(e)) await release(acct, { id: mpId(uploadId), key: path });
    throw e;
  }
  if (acct && isCounted(path)) await tagPart(acct, uploadId, partNumber, uploadedPart.etag, length);

  return new Response(null, {
    headers: {
      "Content-Type": "application/json",
      etag: uploadedPart.etag,
    },
  });
}

export async function onRequestPut(context) {
  if (isCrossOriginRequest(context)) return crossOriginRejectedResponse();
  if(!(await get_auth_status(context))){
    return unauthorizedResponse();
   }
  const url = new URL(context.request.url);

  if (new URLSearchParams(url.search).has("uploadId")) {
    return withBadPath(() => onRequestPutMultipart(context));
  }

  let bucket, path: string;
  try {
    [bucket, path] = parseBucketPath(context);
  } catch (e: any) {
    // L10：路径解码失败返回 400，而不是 500
    if (e?.status === 400) return new Response("路径无效", { status: 400 });
    throw e;
  }
  if (!bucket) return notFound();

  const request: Request = context.request;
  const user = await getRequestUser(context);
  const acct = await accounting(context.env, bucket, user);

  let content: any = request.body;
  let sizeHint: number | null = null; // 本次写入的字节数（用于配额预留）
  const length = parseContentLength(request.headers);
  if (Number.isNaN(length)) return new Response("Content-Length 无效", { status: 400 });
  const customMetadata: Record<string, string> = {};
  if (user) customMetadata[OWNER_META] = user.username;
  // 之前这里完全没有设置 httpMetadata，导致所有走普通 PUT（非分片）上传的文件
  // 在 R2 里都没有存储 content-type——只有超过分片阈值、走 multipart 上传的
  // 大文件才会被正确设置。列表接口读到 httpMetadata.contentType 为 undefined 时
  // 前端只能把文件当成通用的 'application/octet-stream'，导致缩略图/预览图标
  // 完全无法显示，即使 customMetadata.thumbnail 本身是有效的。
  let contentType: string | undefined = pickContentType(request.headers.get("content-type"), path);

  if (request.headers.has("x-amz-copy-source")) {
    let sourceName: string;
    try {
      sourceName = decodeURIComponent(request.headers.get("x-amz-copy-source"));
    } catch {
      return new Response("无效的复制源", { status: 400 });
    }
    // 修复：此前复制源完全不做权限检查，只要对目标目录有写权限，
    // 就能把任意路径（其他用户的目录、内部文件）的内容复制到自己目录里读出来。
    const sourceReadable =
      isSafeKey(sourceName) &&
      (isInternalPath(sourceName)
        ? isThumbnailKey(sourceName)
        : await checkPathPermission(context, sourceName, false));
    if (!sourceReadable) return unauthorizedResponse();

    const source = await bucket.get(sourceName);
    if (!source) return new Response("复制源不存在", { status: 404 });
    content = source.body;
    sizeHint = source.size;
    if (source.customMetadata?.thumbnail)
      customMetadata.thumbnail = source.customMetadata.thumbnail;
    // 复制/移动场景下，前端发出的 Content-Type 请求头固定是占位值
    // "application/octet-stream"，并不代表源文件的真实类型；这里改为沿用
    // 源对象已经存储的 content-type，避免复制/移动后类型被错误覆盖成占位值。
    contentType = source.httpMetadata?.contentType || contentType;
  }

  // F-f1e9948135：缩略图只允许创建（见文件头说明）。字节的 sha1 必须
  // 等于 key 里的摘要；已有对象不覆盖，内容相同视为幂等成功。
  if (isThumbnailKey(path)) {
    const bytes = await readBodyCapped(content, THUMBNAIL_MAX_BYTES);
    if (!bytes) return new Response("缩略图过大", { status: 413 });
    const digest = path.slice(path.lastIndexOf("/") + 1, -".png".length);
    if ((await sha1Hex(bytes)) !== digest) {
      return new Response("缩略图内容与摘要不符", { status: 400 });
    }
    // 缩略图记在创建者名下（也计入全站）：否则任何可写账户都能无限上传
    // 不同内容的"缩略图"绕过配额。
    const r = await guardedPut(acct, path, bytes.byteLength, true, () =>
      bucket.put(path, bytes, {
        onlyIf: { etagDoesNotMatch: "*" },
        httpMetadata: { contentType: "image/png" },
        customMetadata: user ? { [OWNER_META]: user.username } : undefined,
      })
    );
    if (r.refusal) return refusalResponse(r.refusal);
    const obj = (r as any).obj;
    if (!obj) {
      // 已存在且内容必然相同（摘要即内容），幂等成功。
      return new Response(JSON.stringify({ key: path, existed: true }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    const { key, size, uploaded } = obj;
    return new Response(JSON.stringify({ key, size, uploaded }), {
      headers: { "Content-Type": "application/json" },
    });
  }

  const thumbnailHeader = request.headers.get("fd-thumbnail");
  if (thumbnailHeader && /^[0-9a-f]{40}$/.test(thumbnailHeader))
    customMetadata.thumbnail = thumbnailHeader;

  // F3：服务端撞名保护。客户端发 If-None-Match: * 时，只有目标不存在才写入；
  // 已存在则 bucket.put 返回 null，这里返回 412，拒绝静默覆盖。
  // （不发该头时保持原来的覆盖行为，向后兼容；复制/粘贴也走这条 PUT。）
  const putOptions: Record<string, any> = {
    customMetadata,
    httpMetadata: contentType ? { contentType } : undefined,
  };
  const onlyNew = (request.headers.get("if-none-match") || "").trim() === "*";
  const exists = () =>
    new Response(JSON.stringify({ error: "目标文件已存在" }), { status: 412, headers: { "Content-Type": "application/json" } });
  const old = await bucket.head(path);
  if (onlyNew && old) return exists();
  // 写入总是带条件：原来不存在 → 只创建；存在 → 只覆盖读到的那一版。
  // 同一个 key 的并发写入，输的一方得到 412，而不是互相覆盖。
  putOptions.onlyIf = onlyIfFor(old);

  // 配额：写入前按净增量预留。大小来自复制源或 Content-Length。
  if (sizeHint === null) {
    if (length !== null) content = capStream(content, length);
    else if (acct && isCounted(path)) return new Response("需要 Content-Length", { status: 411 });
    sizeHint = length ?? 0;
  }
  let result: any;
  try {
    result = await guardedPut(acct, path, sizeHint, !old, () => bucket.put(path, content, putOptions));
  } catch (e: any) {
    if (/FixedLengthStream|content.?length|expected \d+ bytes|too (many|few) bytes/i.test(String(e?.message || e))) {
      return new Response("请求体长度与 Content-Length 不符", { status: 400 });
    }
    throw e;
  }
  if (result.refusal) return refusalResponse(result.refusal);
  const obj = result.obj;
  if (!obj) {
    if (onlyNew || !old) return exists();
    return new Response(JSON.stringify({ error: "文件在写入期间被其他请求修改，请重试" }), {
      status: 412,
      headers: { "Content-Type": "application/json" },
    });
  }
  const { key, size, uploaded } = obj;
  return new Response(JSON.stringify({ key, size, uploaded }), {
    headers: { "Content-Type": "application/json" },
  });
}

export async function onRequestHead(context) {
  // HEAD请求用于检查写入权限，不实际执行操作
  if(!(await get_auth_status(context))){
    // 不设置WWW-Authenticate头，避免弹出浏览器登录框
    return new Response("没有操作权限", {
        status: 403, // 使用403而不是401，避免触发浏览器认证
        headers: {
          "Content-Type": "text/plain"
        },
    });
   }

  // 如果有权限，返回200状态码
  return new Response(null, { status: 200 });
}

export async function onRequestDelete(context) {
  if (isCrossOriginRequest(context)) return crossOriginRejectedResponse();
  if(!(await get_auth_status(context))){
    return unauthorizedResponse();
   }
  let bucket, path: string;
  try {
    [bucket, path] = parseBucketPath(context);
  } catch (e: any) {
    // L10：路径解码失败返回 400，而不是 500
    if (e?.status === 400) return new Response("路径无效", { status: 400 });
    throw e;
  }
  if (!bucket) return notFound();

  // F-f1e9948135：缩略图不能用通用 DELETE 删（会被用来删别人的预览）；
  // 只在删文件时经引用检查清理（deleteUnreferencedThumbnails）。
  if (isThumbnailKey(path)) {
    return new Response("缩略图不允许直接删除", { status: 403 });
  }

  // DELETE ?uploadId=…：中止分片上传并释放它的额度预留（客户端失败/取消时调用；
  // 没人调用时由预留过期 + sweepMultipart 兜底）。中止没成功就不释放额度。
  const abortId = new URL(context.request.url).searchParams.get("uploadId");
  if (abortId) {
    const au = await getRequestUser(context);
    const aa = await accounting(context.env, bucket, au);
    if (aa) {
      const denied = await checkBinding(aa, abortId, path);
      if (denied) return denied;
      if (!(await abortAndRelease(aa, abortId, path))) return new Response("中止失败，请稍后重试", { status: 503 });
    } else {
      try {
        const mp = await bucket.resumeMultipartUpload(path, abortId);
        await mp.abort();
      } catch {
        // 已完成或已中止：忽略
      }
    }
    return new Response(null, { status: 204 });
  }

  // N1：先读原文件的缩略图摘要（删完就读不到了）。删缩略图是尽力而为：
  // 摘要被其他文件（重命名/复制/重复上传）共享时不删，清理失败也不
  // 影响本次删除的 204。
  let digest: string | null = null;
  try {
    const headObj = await bucket.head(path);
    digest = headObj?.customMetadata?.thumbnail ?? null;
  } catch {
    // 没有元数据就按无缩略图处理。
  }

  await bucket.delete(path);
  // 用量：账本按 R2 现状同步——同一个文件被并发删多次也只减一次。
  const user = await getRequestUser(context);
  const acct = await accounting(context.env, bucket, user);
  if (acct) await syncKeys(bucket, acct.db, [path]);
  if (digest)
    await deleteUnreferencedThumbnails(bucket, [digest], [path], acct ? (removed) => syncKeys(bucket, acct.db, removed) : undefined);
  // N8：删文件时撤销指向它的分享（孤儿记录不留；链接本身已因 etag 比对失效）。
  await deleteSharesForKeys(bucket, [path]);
  return new Response(null, { status: 204 });
}
