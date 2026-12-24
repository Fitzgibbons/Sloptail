import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";

/**
 * Static files by allowlist: everything under one directory is read into
 * memory at start, and a request is answered only if its path is a key in
 * that map. Only the built web app goes in that directory.
 */
export interface StaticFile {
  body: Buffer;
  etag: string;
  type: string;
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

/**
 * "/a/b.js" -> "a/b.js", "/" -> "index.html"; null unless every segment is
 * an ordinary name (letters, digits, - _ . and not starting with a dot).
 */
export function safePath(pathname: string): string | null {
  if (typeof pathname !== "string" || pathname[0] !== "/") return null;
  if (pathname === "/") return "index.html";
  const segments = pathname.slice(1).split("/");
  if (!segments.every((s) => SEGMENT.test(s))) return null;
  return segments.join("/");
}

/**
 * Which file answers a page request. The web app is a single page that
 * routes itself (/bar, /screen, /admin), so a path that isn't a file gets
 * index.html, but only when it looks like a page: one that names a file
 * type we don't have (/.env, /wp-login.php, /backup.zip) is not found.
 */
export function resolvePage(pathname: string, has: (file: string) => boolean): string | null {
  const file = safePath(pathname);
  if (file === null) return null;
  if (has(file)) return file;
  return file.includes(".") ? null : "index.html";
}

export function loadStatic(root: string): Map<string, StaticFile> {
  const files = new Map<string, StaticFile>();
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!SEGMENT.test(entry.name)) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), rel);
      else if (entry.isFile()) {
        const type = TYPES[extname(entry.name).toLowerCase()];
        if (!type) continue;
        const body = readFileSync(join(dir, entry.name));
        files.set(rel, { body, type, etag: `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"` });
      }
    }
  };
  walk(root, "");
  return files;
}
