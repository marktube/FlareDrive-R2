// WebDAV 接口：/dav/<path>
//
// 沿用网盘本身的约定：
//   - 目录用空对象 "<目录>/_$folder$" 标记（没有标记但下面有对象的前缀也算目录）；
//   - 权限和网页端完全一致（utils/auth.ts），必须用账户登录，不提供匿名访问；
//   - _$flaredrive$/ 内部目录和 _$folder$ 标记对客户端不可见。
//
// R2 没有原生的移动/重命名，MOVE/COPY 是"先暂存、再提交，全部成功后再删除源"，
// 不是原子操作；单个请求能处理的对象数受 Workers 子请求数限制（暂存让每个文件
// 多花一倍子请求，大目录可能触及上限而返回 507，但源和目标都保持原样）。
// 覆盖目标时也一样：旧目标只有在新内容完整提交之后才会被清理，绝不在复制开始
// 前删除。唯一无法完全避免的残留风险：R2 没有目录级原子替换，提交阶段中途失败
// 时目标可能已被部分更新（暂存阶段失败则目标完全不受影响）。

import { getBucket, parseBucketPath } from "@/utils/bucket";
import {
  getRequestUser,
  userCanRead,
  userCanWrite,
  userCanTraverse,
  isSafeKey,
  isInternalPath,
  FOLDER_MARKER,
  UserInfo,
} from "@/utils/auth";
import { isCrossOriginRequest, crossOriginRejectedResponse } from "@/utils/csrf";
import { applyObjectSecurityHeaders, formatContentRange, pickContentType } from "@/utils/response";
import { deleteUnreferencedThumbnails } from "@/utils/thumbnails";
import { deleteSharesForKeys } from "@/utils/shares";
import { encodeKeyForUrl } from "@/utils/signing";
import { isAppleJunkKey } from "@/utils/apple-junk";
import {
  OWNER_META, STAGING_PREFIX, Held, accounting, guardedPut, syncKeys, reserve, confirm, release, heartbeat, isRefusal,
  parseContentLength, capStream, onlyIfFor, isCounted,
} from "@/utils/usage";

const DAV_BASE = "/dav/";
const ALLOW = "OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, COPY, MOVE, PROPFIND";
const WRITE_METHODS = new Set(["PUT", "DELETE", "MKCOL", "COPY", "MOVE", "PROPPATCH", "LOCK", "UNLOCK"]);
const MAX_BUFFERED_UPLOAD = 64 * 1024 * 1024;
// 目录 COPY/MOVE 每个文件约 6 次 R2 调用；Workers 免费版单个请求上限 1000 次
const DEFAULT_MAX_COPY_FILES = 150;
const MAX_KEY_BYTES = 1024; // R2 的 key 长度上限

type Resource =
  | { kind: "none" }
  | { kind: "file"; object: any }
  | { kind: "dir" };

function davHeaders(extra: Record<string, string> = {}): Headers {
  return new Headers({ DAV: "1, 2", "MS-Author-Via": "DAV", ...extra });
}

function text(status: number, body = "", extra: Record<string, string> = {}): Response {
  return new Response(body || null, { status, headers: davHeaders(extra) });
}

function unauthorized(): Response {
  // WebDAV 客户端必须收到 Basic 质询才会发送凭据。质询只出现在 /dav/ 下，
  // 写操作另有 Origin 校验（utils/csrf.ts），浏览器缓存凭据后也无法被跨站利用。
  return text(401, "需要登录", { "WWW-Authenticate": 'Basic realm="FlareDrive WebDAV", charset="UTF-8"' });
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function hrefFor(path: string, isDir: boolean): string {
  if (!path) return DAV_BASE;
  return DAV_BASE + encodeKeyForUrl(path) + (isDir ? "/" : "");
}

function hasMarkerSegment(path: string): boolean {
  return path.split("/").includes(FOLDER_MARKER);
}

async function resolve(bucket, path: string, wantDir: boolean): Promise<Resource> {
  if (!path) return { kind: "dir" };
  if (!wantDir) {
    const object = await bucket.head(path);
    if (object) return { kind: "file", object };
  }
  const list = await bucket.list({ prefix: path + "/", limit: 1 });
  if (list.objects.length > 0 || (list.delimitedPrefixes || []).length > 0) return { kind: "dir" };
  return { kind: "none" };
}

// L11：最多拉 20 页（2 万个对象）。超过时 truncated 为 true，调用方必须
// 拒绝操作（返回 507），而不是对不完整的 key 集合执行删除/复制。
const LIST_ALL_MAX_PAGES = 20;

// N1：withMetadata 为 true 时顺带收集各对象的 customMetadata.thumbnail
// 摘要（供目录删除时清理缩略图），一次列表拿到 key 和摘要。
async function listAllKeys(
  bucket,
  prefix: string,
  withMetadata = false
): Promise<{ keys: string[]; truncated: boolean; digests: string[]; objects: any[] }> {
  const keys: string[] = [];
  const digests: string[] = [];
  const objects: any[] = [];
  let cursor: string | undefined = undefined;
  let truncated = false;
  for (let page = 0; page < LIST_ALL_MAX_PAGES; page++) {
    const list = await bucket.list({ prefix, cursor, include: withMetadata ? ["customMetadata"] : [] });
    for (const o of list.objects) {
      keys.push(o.key);
      objects.push(o);
      const d = o.customMetadata?.thumbnail;
      if (withMetadata && typeof d === "string") digests.push(d);
    }
    truncated = !!list.truncated;
    if (!list.truncated) break;
    cursor = list.cursor;
  }
  return { keys, truncated, digests, objects };
}

async function deleteKeys(bucket, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 1000) {
    await bucket.delete(keys.slice(i, i + 1000));
  }
}

// stampOwner：COPY 的副本归复制者（传用户名）；MOVE 保持原归属（传 null，原样带过去）。
// onlyIf：最终目标用条件写入，期间被别人写过就返回 "conflict"，不覆盖。
// expect：配额是按列目录时看到的版本算的；源在此期间被换掉就放弃（"changed"）。
async function copyObject(
  bucket,
  from: string,
  to: string,
  stampOwner: string | null,
  onlyIf?: Record<string, string>,
  expect?: { etag: string; size: number },
  record?: Map<string, string> // 记下写出的版本，回滚时只删还是这个版本的
): Promise<"ok" | "missing" | "conflict" | "changed"> {
  const source = await bucket.get(from);
  if (!source) return "missing";
  if (expect && (source.etag !== expect.etag || source.size !== expect.size)) {
    await source.body?.cancel();
    return "changed";
  }
  const written = await bucket.put(to, source.body, {
    httpMetadata: source.httpMetadata,
    customMetadata: stampOwner === null ? source.customMetadata : { ...(source.customMetadata || {}), [OWNER_META]: stampOwner },
    onlyIf,
  });
  if (written) record?.set(to, written.etag);
  return written ? "ok" : "conflict";
}

// ---------------------------------------------------------------------------
// PROPFIND
// ---------------------------------------------------------------------------

function propResponse(href: string, props: string): string {
  return `<D:response><D:href>${xmlEscape(href)}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
}

function dirProps(path: string): string {
  const name = path.split("/").pop() || "";
  return (
    `<D:displayname>${xmlEscape(name)}</D:displayname>` +
    `<D:resourcetype><D:collection/></D:resourcetype>` +
    `<D:getlastmodified>${new Date().toUTCString()}</D:getlastmodified>`
  );
}

function fileProps(object: any): string {
  const name = object.key.split("/").pop() || "";
  const type = object.httpMetadata?.contentType || "application/octet-stream";
  const uploaded = new Date(object.uploaded);
  return (
    `<D:displayname>${xmlEscape(name)}</D:displayname>` +
    `<D:resourcetype/>` +
    `<D:getcontentlength>${object.size}</D:getcontentlength>` +
    `<D:getlastmodified>${uploaded.toUTCString()}</D:getlastmodified>` +
    `<D:creationdate>${uploaded.toISOString()}</D:creationdate>` +
    `<D:getetag>${xmlEscape(object.httpEtag)}</D:getetag>` +
    `<D:getcontenttype>${xmlEscape(type)}</D:getcontenttype>`
  );
}

async function propfind(context, bucket, user: UserInfo, path: string, wantDir: boolean): Promise<Response> {
  const env = context.env;
  const res = await resolve(bucket, path, wantDir);
  if (res.kind === "none") return text(404, "Not found");

  const parts: string[] = [];

  if (res.kind === "file") {
    // F8：不存在和无权限返回同一个 404，不让已登录用户用 404/403 的区别
    // 探测某个 key 是否存在于自己无权读取的目录里（与 /raw/ 的统一 404 一致）。
    if (!userCanRead(user, env, path)) return text(404, "Not found");
    parts.push(propResponse(hrefFor(path, false), fileProps(res.object)));
  } else {
    const prefix = path ? path + "/" : "";
    if (prefix && !userCanTraverse(user, env, prefix)) return text(404, "Not found");
    parts.push(propResponse(hrefFor(path, true), dirProps(path)));

    const depth = context.request.headers.get("Depth");
    if (depth !== "0") {
      // Depth: infinity 也按 1 处理
      // L11：最多拉 20 页（2 万个对象）；超过时返回 507，而不是静默返回不完整列表
      let cursor: string | undefined = undefined;
      let truncated = false;
      for (let page = 0; page < LIST_ALL_MAX_PAGES; page++) {
        const list = await bucket.list({ prefix, delimiter: "/", cursor, include: ["httpMetadata"] });
        for (const folder of list.delimitedPrefixes || []) {
          if (isInternalPath(folder) || !userCanTraverse(user, env, folder)) continue;
          const p = folder.replace(/\/$/, "");
          parts.push(propResponse(hrefFor(p, true), dirProps(p)));
        }
        for (const object of list.objects) {
          const name = object.key.slice(prefix.length);
          if (name === FOLDER_MARKER || !name) continue;
          if (!userCanRead(user, env, object.key)) continue;
          parts.push(propResponse(hrefFor(object.key, false), fileProps(object)));
        }
        truncated = !!list.truncated;
        if (!list.truncated) break;
        cursor = list.cursor;
      }
      if (truncated) return text(507, "目录过大，无法完整列出，请分目录查看");
    }
  }

  const xml = `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${parts.join("")}</D:multistatus>`;
  return new Response(xml, {
    status: 207,
    headers: davHeaders({ "Content-Type": 'application/xml; charset="utf-8"' }),
  });
}

// ---------------------------------------------------------------------------
// GET / HEAD / PUT / DELETE / MKCOL
// ---------------------------------------------------------------------------

async function getFile(context, bucket, user: UserInfo, path: string, headOnly: boolean): Promise<Response> {
  if (!path) return text(headOnly ? 200 : 405, "", { Allow: ALLOW });
  if (!userCanRead(user, context.env, path)) {
    // F8：无权读取时返回 404（而不是 403），不透露该路径是否存在；
    // 只有"路过"的目录（可进入但不可读文件本身）才返回 405。
    return text(userCanTraverse(user, context.env, path + "/") ? 405 : 404, "", { Allow: ALLOW });
  }

  const request: Request = context.request;
  const object = headOnly
    ? await bucket.head(path)
    : await bucket.get(path, { range: request.headers, onlyIf: request.headers });
  if (!object) {
    const res = await resolve(bucket, path, true);
    return res.kind === "dir" ? text(405, "", { Allow: ALLOW }) : text(404, "Not found");
  }

  const headers = davHeaders();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("Accept-Ranges", "bytes");
  headers.set("Last-Modified", new Date(object.uploaded).toUTCString());
  headers.set("Cache-Control", "private, no-cache");
  applyObjectSecurityHeaders(headers, path);

  if (headOnly) {
    headers.set("Content-Length", String(object.size));
    return new Response(null, { status: 200, headers });
  }
  if (!("body" in object) || !object.body) return new Response(null, { status: 304, headers });
  if (request.headers.get("range") && object.range) {
    headers.set("Content-Range", formatContentRange(object.range, object.size));
    return new Response(object.body, { status: 206, headers });
  }
  return new Response(object.body, { status: 200, headers });
}

async function putFile(context, bucket, user: UserInfo, path: string, wantDir: boolean): Promise<Response> {
  if (!path || wantDir) return text(405, "不能对目录执行 PUT", { Allow: ALLOW });
  if (!userCanWrite(user, context.env, path)) return text(403, "没有写入权限");

  // 苹果垃圾文件：Finder 在每个打开过的目录下写 .DS_Store（存视图设置），
  // 还会带 ._*(AppleDouble) 等元数据文件。拦在落盘之前，目录里就不会
  // 攒垃圾；Finder 对 .DS_Store 写失败是静默的，不会弹错。
  if (isAppleJunkKey(path)) return text(403, "不允许写入 macOS 系统文件（如 .DS_Store）");

  const dir = await bucket.list({ prefix: path + "/", limit: 1 });
  if (dir.objects.length > 0) return text(405, "同名目录已存在");

  const request: Request = context.request;
  const oldObj = await bucket.head(path);
  const existed = !!oldObj;

  // R2 的流式写入需要事先知道长度；没有 Content-Length（分块传输）时只能先读进内存
  let body: any = request.body;
  const length = parseContentLength(request.headers);
  if (Number.isNaN(length)) return text(400, "Content-Length 无效");
  let size: number;
  if (length === null) {
    const buffered = await request.arrayBuffer();
    if (buffered.byteLength > MAX_BUFFERED_UPLOAD) return text(413, "文件过大，请使用带 Content-Length 的上传");
    body = buffered;
    size = buffered.byteLength;
  } else {
    body = capStream(body, length);
    size = length;
  }

  // 配额：有 Content-Length 的在读取请求体之前就预留/拒绝；分块上传的在缓冲之后按
  // 实际大小预留。超额返回 507 Insufficient Storage（RFC 4918）。
  const acct = await accounting(context.env, bucket, user);
  const contentType = pickContentType(request.headers.get("Content-Type"), path);
  let result: any;
  try {
    result = await guardedPut(acct, path, size, !existed, () =>
      bucket.put(path, body, {
        httpMetadata: contentType ? { contentType } : undefined,
        customMetadata: { [OWNER_META]: user.username },
        onlyIf: onlyIfFor(oldObj),
      })
    );
  } catch (e: any) {
    if (/FixedLengthStream|content.?length|expected \d+ bytes|too (many|few) bytes/i.test(String(e?.message || e))) {
      return text(400, "请求体长度与 Content-Length 不符");
    }
    throw e;
  }
  if (result.refusal) return text(result.refusal.status, result.refusal.body.error);
  if (!result.obj) return text(412, "文件在写入期间被其他请求修改，请重试");
  return text(existed ? 204 : 201);
}

async function deleteResource(context, bucket, user: UserInfo, path: string, wantDir: boolean): Promise<Response> {
  if (!path) return text(403, "不能删除根目录");
  const res = await resolve(bucket, path, wantDir);
  if (res.kind === "none") return text(404, "Not found");

  if (res.kind === "file") {
    // N5（F8 的另一半）：不存在和无权限返回同一个 404，不让已登录用户
    // 用 404/403 的区别探测某个 key 是否存在于自己无权写入的目录里。
    if (!userCanWrite(user, context.env, path)) return text(404, "Not found");
    // N1：resolve() 里已经 head 过，缩略图摘要直接取现成的。
    const digest = res.object?.customMetadata?.thumbnail ?? null;
    await bucket.delete(path);
    // 用量：账本按 R2 现状同步（含顺带删掉的缩略图）
    const acct = await accounting(context.env, bucket, user);
    if (acct) await syncKeys(bucket, acct.db, [path]);
    // 删缩略图是尽力而为：摘要被其他文件共享时不删，清理失败也不影响 204。
    if (digest)
      await deleteUnreferencedThumbnails(bucket, [digest], [path], acct ? (removed) => syncKeys(bucket, acct.db, removed) : undefined);
    // N8：删文件时撤销指向它的分享（见 items DELETE）。
    await deleteSharesForKeys(bucket, [path]);
    return text(204);
  }

  const prefix = path + "/";
  // N5：同上，无权限删目录也返回 404（而不是 403）。
  if (!userCanWrite(user, context.env, prefix)) return text(404, "Not found");
  // L11：目录过大时拒绝删除，而不是删掉不完整的 key 集合后报成功
  // N1：一次列表同时拿到 key 和缩略图摘要（删完就读不到了）。
  const { keys, truncated, digests } = await listAllKeys(bucket, prefix, true);
  if (truncated) return text(507, "目录过大，无法完整删除，请分批操作");
  await deleteKeys(bucket, keys);
  const acct = await accounting(context.env, bucket, user);
  if (acct) await syncKeys(bucket, acct.db, keys);
  await deleteUnreferencedThumbnails(bucket, digests, keys, acct ? (removed) => syncKeys(bucket, acct.db, removed) : undefined);
  // N8：删目录时撤销指向其中文件的分享（见 items DELETE）。
  await deleteSharesForKeys(bucket, keys);
  return text(204);
}

async function mkcol(context, bucket, user: UserInfo, path: string): Promise<Response> {
  if (!path) return text(405, "根目录已存在", { Allow: ALLOW });
  const request: Request = context.request;
  if (request.body && (await request.arrayBuffer()).byteLength > 0) return text(415, "MKCOL 不支持请求体");

  const marker = `${path}/${FOLDER_MARKER}`;
  if (!userCanWrite(user, context.env, marker)) return text(403, "没有写入权限");

  const existing = await resolve(bucket, path, false);
  if (existing.kind !== "none") return text(405, "同名文件或目录已存在", { Allow: ALLOW });

  const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  if (parent && (await resolve(bucket, parent, true)).kind !== "dir") return text(409, "上级目录不存在");

  // 只创建：并发写进来的非空同名对象不能被空标记盖掉
  if (!(await bucket.put(marker, new Uint8Array(0), { onlyIf: { etagDoesNotMatch: "*" } }))) return text(405, "同名文件或目录已存在", { Allow: ALLOW });
  const acct = await accounting(context.env, bucket, user);
  if (acct) await syncKeys(bucket, acct.db, [marker]);
  return text(201);
}

// ---------------------------------------------------------------------------
// COPY / MOVE
// ---------------------------------------------------------------------------

function parseDestination(context): { path: string; wantDir: boolean } | null {
  const header = context.request.headers.get("Destination");
  if (!header) return null;
  const reqUrl = new URL(context.request.url);
  let url: URL;
  try {
    url = new URL(header, reqUrl);
  } catch {
    return null;
  }
  // V6：比较整个 origin（协议 + 域名 + 端口），不只比较域名
  if (url.origin !== reqUrl.origin) return null;
  if (!url.pathname.startsWith(DAV_BASE)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(url.pathname.slice(DAV_BASE.length));
  } catch {
    return null;
  }
  const wantDir = decoded.endsWith("/");
  const path = decoded.replace(/\/+$/, "");
  if (!path || !isSafeKey(path) || isInternalPath(path) || hasMarkerSegment(path)) return null;
  return { path, wantDir };
}

async function copyOrMove(context, bucket, user: UserInfo, path: string, wantDir: boolean, move: boolean): Promise<Response> {
  const env = context.env;
  if (!path) return text(403, "不能复制或移动根目录");

  const dest = parseDestination(context);
  if (!dest) return text(400, "Destination 无效");
  const to = dest.path;
  if (to === path) return text(403, "源和目标相同");

  // 目标是苹果垃圾文件名时拒绝：不让 .DS_Store 之类的东西借 COPY/MOVE 落到新位置。
  if (isAppleJunkKey(to)) return text(403, "目标文件名不允许（如 .DS_Store）");

  const src = await resolve(bucket, path, wantDir);
  if (src.kind === "none") return text(404, "Not found");
  const isDir = src.kind === "dir";
  const srcPrefix = path + "/";
  const dstPrefix = to + "/";

  // 权限：COPY 需要源的读权限，MOVE 需要源的写权限；目标都需要写权限。
  // N5：无权限也返回 404（而不是 403），不透露源或目标是否存在。
  // R3-6：权限检查必须在祖先检查之前——否则 403 会告诉无权用户该目录
  // 存在（存在返回 403，不存在返回 404）。
  const srcCheck = isDir ? srcPrefix : path;
  const srcOk = move ? userCanWrite(user, env, srcCheck) : userCanRead(user, env, srcCheck);
  const dstOk = userCanWrite(user, env, isDir ? dstPrefix : to);
  if (!srcOk || !dstOk) return text(404, "Not found");

  if (isDir && (dstPrefix.startsWith(srcPrefix) || srcPrefix.startsWith(dstPrefix))) {
    return text(403, "不能把目录复制或移动到它自己的上级或下级目录");
  }

  // 目标已存在：Overwrite: F → 412。注意这里不再像以前那样先删除目标
  // （H3/M5）：旧目标只有在新内容完整提交之后才会被清理。
  const existing = await resolve(bucket, to, false);
  const overwrite = (context.request.headers.get("Overwrite") || "T").toUpperCase() !== "F";
  if (existing.kind !== "none") {
    if (!overwrite) return text(412, "目标已存在");
    // N5：目标目录存在但无权写入，也返回 404，不透露目标是否存在。
    if (existing.kind === "dir" && !userCanWrite(user, env, dstPrefix)) return text(404, "Not found");
    // R3-1：目录源覆盖同名文件时也要查该文件的写权限——上面的 dstOk
    // 只查了 dstPrefix（to + "/"），漏掉了 to 本身；不查的话该文件
    // 会在提交后被当成 stale 删掉。
    if (isDir && existing.kind === "file" && !userCanWrite(user, env, to)) return text(404, "Not found");
  }
  const dstExisted = existing.kind !== "none";
  // 覆盖时需要知道旧目标里有哪些 key：提交完成后删掉不在新内容里的旧文件
  // （替换而不是合并；文件/目录类型互换时，旧目标的整个 key 也在这里面）。
  // L11：旧目标过大、枚举不完整时直接拒绝，避免清理掉不完整的集合。
  let oldDstKeys: string[] = [];
  let oldObjects: any[] = []; // 旧目标（大小/归属用于配额抵扣，etag 用于条件写入）
  if (existing.kind === "dir") {
    const listed = await listAllKeys(bucket, dstPrefix, true);
    if (listed.truncated) return text(507, "目标目录过大，无法完整枚举，请分批操作");
    oldDstKeys = listed.keys;
    oldObjects = listed.objects;
  } else if (existing.kind === "file") {
    oldDstKeys = [to];
    oldObjects = [existing.object];
  }
  const oldByKey = new Map<string, any>(oldObjects.map((o) => [o.key, o]));

  // L11：源目录过大、枚举不完整时直接拒绝，不能只复制其中一部分。
  let srcKeys: string[] = [path];
  let srcObjects: any[] = isDir ? [] : [(src as any).object];
  if (isDir) {
    const listed = await listAllKeys(bucket, srcPrefix, true);
    if (listed.truncated) return text(507, "源目录过大，无法完整复制，请分批操作");
    srcKeys = listed.keys;
    srcObjects = listed.objects;
  }
  const maxFiles = Number(env.DAV_MAX_COPY_FILES) > 0 ? Number(env.DAV_MAX_COPY_FILES) : DEFAULT_MAX_COPY_FILES;
  if (isDir && srcKeys.length > maxFiles) return text(507, `目录文件过多（超过 ${maxFiles} 个），请分批操作`);
  // COPY 的副本归复制者；MOVE 保持原归属（改名/移动不换主人）。
  const stamp: string | null = move ? null : user.username;
  const stagePrefix = STAGING_PREFIX + crypto.randomUUID() + "/";
  // 写任何东西之前先确认每个暂存 key 和目标 key 都不超长，免得提交到一半失败
  const tooLong = (k: string) => new TextEncoder().encode(k).length > MAX_KEY_BYTES;
  const rels = isDir ? [...srcKeys.map((k) => k.slice(srcPrefix.length)), FOLDER_MARKER] : ["tmp"];
  if (tooLong(to) || rels.some((r) => tooLong(stagePrefix + r) || (isDir && tooLong(dstPrefix + r)))) return text(400, "路径过长");

  // 配额：
  //   - COPY 的净增字节计入复制者和全站；
  //   - 暂存副本（和 MOVE 提交时源/目标的并存）是真实占用的 R2 空间，另外按全站
  //     上限预留（不算账户配额，所以配额将满的账户仍能改名）。
  const acct = await accounting(env, bucket, user);
  const held: Held[] = [];
  const claims: Parameters<typeof reserve>[1][] = [];
  if (acct) {
    const copied = srcObjects.filter((o) => !(isDir && isAppleJunkKey(o.key)));
    const total = copied.reduce((n, o) => n + o.size, 0);
    const largest = copied.reduce((n, o) => Math.max(n, o.size), 0);
    const replaced = oldObjects.reduce((n, o) => n + o.size, 0);
    const extra = move
      ? total + (isDir ? largest : dstExisted ? Math.max(total - replaced, 0) : 0)
      : isDir
        ? largest + Math.min(total, replaced)
        : dstExisted ? total : 0;
    const claim = async (p: Parameters<typeof reserve>[1]) => {
      const r = await reserve(acct, p);
      if (isRefusal(r)) return r;
      if ((r as any).id) { held.push({ id: p.id, key: p.key }); claims.push(p); }
      return null;
    };
    let refused = null;
    if (move) {
      // 独占源路径（并发 MOVE 同一个源只放行一个）。账户这边只登记移动者自己的
      // 文件，并抵扣仍在账本里的源：源还在就不多占，源被并发删掉就按全额占。
      const others = copied.filter((o) => o.customMetadata?.[OWNER_META] !== acct.owner).reduce((n, o) => n + o.size, 0);
      refused = await claim({ id: crypto.randomUUID(), key: path, bytes: total, kind: "move", ttl: 600, creditOwner: others });
      if (refused && refused.status !== 503) return text(423, "源正在被另一个移动操作处理，请稍后重试");
    }
    // 复制，以及"移动到已存在的目录上"（中途失败时源和新内容会并存）：
    // 按新内容全额预留，不抵扣即将被替换的旧文件——它们未必真的会消失。
    // 单个文件的覆盖由预留语句按同名旧对象自动抵扣。
    if (!refused && (!move || (isDir && dstExisted))) {
      refused = await claim({ id: crypto.randomUUID(), key: to, bytes: total, kind: "put", ttl: 600, creditSite: move ? total : 0 });
    }
    // 目标登记：请求中途死掉时，清理任务按它重新清点目标
    if (!refused) refused = await claim({ id: crypto.randomUUID(), key: to, bytes: 0, kind: "journal", ttl: 600 });
    if (!refused && extra > 0) {
      refused = await claim({ id: crypto.randomUUID(), key: stagePrefix, bytes: extra, kind: "stage", ttl: 600 });
    }
    if (refused) {
      for (const h of held) await release(acct, h);
      return text(refused.status, refused.body.error);
    }
  }
  const stopHeartbeat = acct ? heartbeat(acct, held) : () => {};
  let staleDeleted: string[] = [];

  // H3/M5：两阶段复制。阶段一先把全部内容写到暂存区（源和原目标
  // 都原封不动）；阶段二逐个提交到最终位置，提交完再删暂存副本；全部成功后
  // 才删源（MOVE）并清理旧目标里多余的文件。任何一步失败都保留源；
  // 目标在暂存阶段失败时完全不受影响。
  // F-6373d0c791：暂存区必须放在内部前缀 _$flaredrive$/staging/ 下，
  // 不能放在目标目录里——此前暂存副本在目标树下，对目标有读权限但对源
  // 无权的用户能在提交前（或清理失败后）直接读到源文件内容。内部前缀
  // 任何账户都列不出、读不到（userCanRead/userCanTraverse 直接拒绝）。
  const staged: string[] = []; // 已写入暂存区、尚未提交的 key
  const allStaged: string[] = []; // 用过的全部暂存 key：结束时一起从账本里清掉
  const committed: string[] = []; // 已提交到最终位置的 key
  const versions = new Map(srcObjects.map((o) => [o.key, { etag: o.etag, size: o.size }]));
  let committedAll = false; // 全部提交完成之后，失败也不再回滚已提交的文件
  // 成功或失败都一样：把账本同步到 R2 的实际状态（已提交多少记多少），
  // 同步成功才释放预留；同步失败则预留继续占着。
  const settle = async () => {
    stopHeartbeat();
    if (!acct) return;
    let leftovers: string[] = [];
    try {
      leftovers = (await bucket.list({ prefix: stagePrefix, limit: 1000 })).objects.map((o) => o.key);
    } catch {}
    const ok = await syncKeys(bucket, acct.db, [...committed, ...staleDeleted, to, ...allStaged, ...leftovers]);
    if (ok) await syncKeys(bucket, acct.db, move ? srcKeys : [], held);
  };
  const abort = async (msg: string, status = 507): Promise<Response> => {
    try {
      await deleteKeys(bucket, staged);
    } catch {}
    // 尚未全部提交时，删掉本次新建的文件（原来不存在的 key）作为回滚；
    // 覆盖掉的旧文件无法恢复成旧内容，留着比删掉好。
    if (!committedAll) {
      try {
        // 只删仍是本次写出的那一版：别人后写的同名文件不能动
        const mine: string[] = [];
        for (const k of committed.filter((k) => !oldByKey.has(k))) {
          if ((await bucket.head(k))?.etag === written.get(k)) mine.push(k);
        }
        await deleteKeys(bucket, mine);
      } catch {}
    }
    await settle();
    return text(status, msg);
  };
  const lost = (msg: string) => abort("目标在复制期间被其他请求修改，" + msg, 412);
  // 提交前复查：预留过期了（超过心跳的绝对期限）就得重新申请，放不下则不提交
  const lapsed = async (): Promise<Response | null> => {
    for (const p of acct ? claims : []) {
      const c = await confirm(acct, p);
      if (isRefusal(c)) return abort(c.body.error, c.status);
    }
    return null;
  };
  const written = new Map<string, string>(); // 本次提交到最终位置的版本
  const conditionFor = (key: string) => onlyIfFor(oldByKey.get(key) || null);
  try {
    if (!isDir) {
      if (dstExisted) {
        // 覆盖单个文件：先写到内部暂存区的临时 key 再提交（R2 的 PUT
        // 本身是原子的，提交失败时旧文件仍在；临时 key 同样不能放在
        // 目标目录下，理由见 F-6373d0c791）。
        const tmp = stagePrefix + "tmp";
        if ((await copyObject(bucket, path, tmp, stamp, undefined, versions.get(path))) !== "ok") return await abort("源在复制期间被修改，目标未改动", 412);
        staged.push(tmp);
        allStaged.push(tmp);
        const no = await lapsed();
        if (no) return no;
        const r = await copyObject(bucket, tmp, to, stamp, conditionFor(to), undefined, written);
        if (r === "conflict") return await lost("目标未改动");
        if (r !== "ok") return await abort("复制失败，目标未改动");
        committed.push(to);
        await bucket.delete(tmp);
        staged.splice(staged.indexOf(tmp), 1);
      } else {
        const no = await lapsed();
        if (no) return no;
        const r = await copyObject(bucket, path, to, stamp, conditionFor(to), versions.get(path), written);
        if (r === "changed") return await abort("源在复制期间被修改，目标未改动", 412);
        if (r === "conflict") return await lost("目标未改动");
        if (r !== "ok") return await abort("复制失败，目标未改动");
        committed.push(to);
      }
      committedAll = true;
      if (move) await bucket.delete(path);
    } else {
      const keys = srcKeys; // 已在上面枚举并检查过完整性
      // 阶段一：暂存全部源文件（源和目标都原封不动）
      for (const key of keys) {
        // 苹果垃圾文件不进新目录（元数据，不是内容）；MOVE 时它们仍随源
        // 一起删掉（下面的 deleteKeys 用的是完整 keys），等于顺手清理。
        if (isAppleJunkKey(key)) continue;
        const stagedKey = stagePrefix + key.slice(srcPrefix.length);
        const r = await copyObject(bucket, key, stagedKey, stamp, undefined, versions.get(key));
        if (r !== "ok") {
          return await abort("复制失败，源和目标均未改动", r === "changed" ? 412 : 507);
        }
        staged.push(stagedKey);
        allStaged.push(stagedKey);
      }
      // 源目录没有显式标记时，给目标补一个，保证空目录也能显示
      if (!keys.includes(srcPrefix + FOLDER_MARKER)) {
        await bucket.put(stagePrefix + FOLDER_MARKER, new Uint8Array(0));
        staged.push(stagePrefix + FOLDER_MARKER);
        allStaged.push(stagePrefix + FOLDER_MARKER);
      }
      // 阶段二：逐个提交到最终位置（提交完成后删除暂存副本）
      const no = await lapsed();
      if (no) return no;
      for (const stagedKey of [...staged]) {
        const target = dstPrefix + stagedKey.slice(stagePrefix.length);
        const r = await copyObject(bucket, stagedKey, target, stamp, conditionFor(target), undefined, written);
        if (r !== "ok") {
          const msg = dstExisted ? "复制失败，目标可能已被部分更新" : "复制失败，操作已取消";
          return r === "conflict" ? await lost(msg) : await abort(msg);
        }
        committed.push(target);
        await bucket.delete(stagedKey);
        staged.splice(staged.indexOf(stagedKey), 1);
      }
      // 全部提交成功后，删掉旧目标里不在新内容里的文件（替换而不是合并）。
      // R3-1 纵深防御：只删调用者有写权限的 key——正常情况下 oldDstKeys
      // 都在已查过权限的 dstPrefix 下（或上面已查过的同名文件），这里
      // 只是兜底，防止将来改动漏查时误删权限外的文件。
      const stale = oldDstKeys.filter((k) => !committed.includes(k) && userCanWrite(user, env, k));
      if (stale.length > 0) await deleteKeys(bucket, stale);
      staleDeleted = stale;
      committedAll = true;
      // 全部复制成功之后才删除源
      if (move) await deleteKeys(bucket, keys);
    }
  } catch (e) {
    console.error("dav copy/move failed:", e);
    return await abort("复制过程中出错，操作已取消");
  }

  await settle();
  return text(dstExisted ? 204 : 201);
}

// ---------------------------------------------------------------------------
// M10：LOCK / UNLOCK / PROPPATCH 不提供真正的锁。以前这里返回假的成功
// （每次随机生成一个从不存储的 opaquelocktoken、UNLOCK 永远 204、
// PROPPATCH 返回 207 但不持久化任何属性），会让客户端误以为文件已被独占
// 锁定。诚实地返回 405：客户端按"不支持锁定"继续走（Office、Finder 等
// 在 LOCK 失败时都会退回到无锁写入），而不是被假锁误导。
// ---------------------------------------------------------------------------

export async function onRequest(context) {
  const request: Request = context.request;
  const method = request.method.toUpperCase();

  if (WRITE_METHODS.has(method) && isCrossOriginRequest(context)) return crossOriginRejectedResponse();

  const user = await getRequestUser(context);
  if (!user) return unauthorized();

  // V5：OPTIONS 也要先通过认证，不再匿名返回 Allow 列表
  if (method === "OPTIONS") {
    return new Response(null, { status: 200, headers: davHeaders({ Allow: ALLOW, "Content-Length": "0" }) });
  }

  const bucket = getBucket(context);
  if (!bucket) return text(500, "存储桶未配置");

  let decoded: string;
  try {
    decoded = parseBucketPath(context)[1];
  } catch {
    return text(400, "路径无效");
  }
  const wantDir = decoded === "" || new URL(request.url).pathname.endsWith("/");
  const path = decoded.replace(/\/+$/, "");

  if (path) {
    if (!isSafeKey(path)) return text(400, "路径无效");
    if (isInternalPath(path) || hasMarkerSegment(path)) return text(404, "Not found");
  }

  try {
    switch (method) {
      case "PROPFIND":
        return await propfind(context, bucket, user, path, wantDir);
      case "GET":
        return await getFile(context, bucket, user, path, false);
      case "HEAD":
        return await getFile(context, bucket, user, path, true);
      case "PUT":
        return await putFile(context, bucket, user, path, wantDir);
      case "DELETE":
        return await deleteResource(context, bucket, user, path, wantDir);
      case "MKCOL":
        return await mkcol(context, bucket, user, path);
      case "COPY":
        return await copyOrMove(context, bucket, user, path, wantDir, false);
      case "MOVE":
        return await copyOrMove(context, bucket, user, path, wantDir, true);
      case "LOCK":
      case "UNLOCK":
      case "PROPPATCH":
        // M10：不支持锁定，返回 405（见文件上方说明）
        return text(405, "不支持锁定操作", { Allow: ALLOW });
      default:
        return text(405, "Method not allowed", { Allow: ALLOW });
    }
  } catch (e) {
    console.error("dav error:", method, e);
    return text(500, "服务器内部错误");
  }
}
