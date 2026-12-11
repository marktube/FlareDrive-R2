// macOS / Apple 客户端写进 WebDAV 的元数据文件。
//
// 这些不是用户内容：.DS_Store 存目录视图设置，._* 是 AppleDouble
//（带扩展属性的文件在非 HFS 卷上的伴生文件），其余是 Spotlight /
// 回收站 / fseventsd 的目录。Finder 打开过的每个目录都会多出这些
// 文件，拦在落盘之前，目录里就不会攒垃圾。
//
// 判断只看最后一段（文件名）：目录名本身是这些名字时同样命中。
// 以 `._` 开头的文件在 macOS 上永远是 AppleDouble，不存在合法用户
// 文件叫这个名字的情况。

const APPLE_JUNK_NAMES = new Set([
  ".DS_Store",
  ".AppleDouble",
  ".Spotlight-V100",
  ".Trashes",
  ".fseventsd",
  ".TemporaryItems",
  ".VolumeIcon.icns",
]);

export function isAppleJunkName(name: string): boolean {
  if (typeof name !== "string" || !name) return false;
  if (name.startsWith("._")) return true;
  return APPLE_JUNK_NAMES.has(name);
}

export function isAppleJunkKey(key: string): boolean {
  if (typeof key !== "string") return false;
  const slash = key.lastIndexOf("/");
  return isAppleJunkName(slash >= 0 ? key.slice(slash + 1) : key);
}
