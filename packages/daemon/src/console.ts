import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ServerResponse } from "node:http";

/**
 * The console (spec: Web 控制台四视图 — 包/Run/待审/定时). One static HTML
 * file, zero build step; the daemon serves it at GET /. The shared token is
 * embedded in the console URL's query string; the page's JS reads it from
 * location.search and attaches it to every fetch/SSE call — no cookie, no
 * extra storage.
 */
export function consoleHtml(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return readFileSync(resolve(here, "console.html"), "utf8");
}

/** Send the console page (or 404 body when the asset is missing — dev safety). */
export function sendConsole(res: ServerResponse): void {
  let html: string;
  try {
    html = consoleHtml();
  } catch {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("console.html missing");
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(html);
}
