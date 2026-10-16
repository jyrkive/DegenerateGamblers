import { posix } from "node:path";

const ASSET_PREFIX = "/assets/";

const CONTENT_TYPES: ReadonlyMap<string, string> = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".map", "application/json; charset=utf-8"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".ico", "image/x-icon"],
]);

// The path, under dist/viewer-web/assets, of a request for /assets/<path>. Null when the request is not an asset or the
// path would leave the folder: an encoded or raw ".." segment, a backslash, a NUL, an absolute path or a bad escape.
export function assetRelativePath(requestPath: string): string | null {
  if (!requestPath.startsWith(ASSET_PREFIX)) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(requestPath.slice(ASSET_PREFIX.length));
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) {
    return null;
  }
  const normalized = posix.normalize(decoded);
  if (normalized === "" || normalized === "." || posix.isAbsolute(normalized)) {
    return null;
  }
  if (normalized.split("/").includes("..")) {
    return null;
  }
  return normalized;
}

// The Content-Type of a served file, from its extension. Unknown extensions are served as bytes.
export function contentTypeOf(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  const extension = dot === -1 ? "" : fileName.slice(dot).toLowerCase();
  return CONTENT_TYPES.get(extension) ?? "application/octet-stream";
}
