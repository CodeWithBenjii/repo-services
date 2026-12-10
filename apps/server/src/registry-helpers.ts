import type { BlobRow } from "@repo-services/db";
import type { CacheEntry } from "@repo-services/proxy";
import { contentDisposition, serveFilePath, type ServeFileOptions } from "@repo-services/http";
import type { Request, Response } from "express";

import type { RegistryContext } from "./auth";
import type { ProxyRequestState } from "./observability";

interface ByteRange { start: number; end: number; }
function parseRange(header: string | undefined, total: number): ByteRange | "invalid" | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim()); if (!match) return null;
  const [, rawStart, rawEnd] = match; if (rawStart === "" && rawEnd === "") return "invalid";
  if (rawStart === "") {
    const suffix = Number(rawEnd); if (!Number.isFinite(suffix) || suffix <= 0 || total === 0) return "invalid";
    return { start: Math.max(total - suffix, 0), end: total - 1 };
  }
  const start = Number(rawStart); if (!Number.isFinite(start) || start >= total) return "invalid";
  const end = rawEnd === "" ? total - 1 : Math.min(Number(rawEnd), total - 1);
  if (!Number.isFinite(end) || end < start) return "invalid";
  return { start, end };
}

export async function serveBlob(res: Response, ctx: RegistryContext, blob: BlobRow, options: ServeFileOptions = {}): Promise<void> {
  if (!res.locals.origin) res.locals.origin = "local";
  const localPath = ctx.content.localBlobPath(blob.hashSha256);
  if (localPath) { serveFilePath(res, localPath, options); return; }
  const total = blob.size; const range = parseRange(res.req.headers.range, total);
  if (range === "invalid") { res.setHeader("Content-Range", `bytes */${total}`); res.status(416).end(); return; }
  let object;
  try { object = await ctx.content.openBlob(blob.hashSha256, range ?? undefined); }
  catch { res.status(404).type("text/plain; charset=utf-8").send("not found"); return; }
  if (options.etag !== false) res.setHeader("ETag", `"${blob.hashSha256}"`);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Content-Length", String(object.contentLength));
  if (options.contentType) res.setHeader("Content-Type", options.contentType);
  if (options.filename) res.setHeader("Content-Disposition", contentDisposition(options.filename));
  if (options.lastModified) res.setHeader("Last-Modified", options.lastModified.toUTCString());
  for (const [name, value] of Object.entries(options.headers ?? {})) res.setHeader(name, value);
  if (range) { res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${total}`); res.status(206); } else res.status(200);
  if (res.req.method.toUpperCase() === "HEAD") { object.stream.destroy(); res.end(); return; }
  object.stream.on("error", () => res.destroy()); res.on("close", () => object.stream.destroy()); object.stream.pipe(res);
}

export interface ServeCacheOptions { filename?: string; contentType?: string; extraHeaders?: Record<string, string>; }
export async function serveCacheEntry(res: Response, ctx: RegistryContext, entry: CacheEntry, options: ServeCacheOptions = {}): Promise<void> {
  res.locals.origin = entry.origin ?? "unknown";
  const state = res.locals.proxy as ProxyRequestState | undefined;
  if (state) {
    state.origin = entry.origin;
    state.upstreamId = entry.upstreamId ?? state.upstreamId;
    if (entry.origin === "cache_fresh") state.cacheResult = "fresh";
    if (entry.origin === "cache_stale") state.cacheResult = "stale";
    if (entry.origin === "upstream_live" && !state.upstreamOutcome) state.upstreamOutcome = "success";
  }
  const etag = `"${entry.blob.hashSha256}"`;
  if (res.req.get("if-none-match") === etag) { res.status(304).end(); return; }
  const remaining = Math.max(0, Math.floor((entry.expiresAt.getTime() - Date.now()) / 1000));
  res.setHeader("ETag", etag); res.setHeader("Cache-Control", `public, max-age=${remaining}`);
  for (const [name, value] of Object.entries(entry.headers)) {
    if (["content-type", "content-length", "cache-control", "etag", "last-modified"].includes(name)) continue;
    res.setHeader(name, value);
  }
  for (const [name, value] of Object.entries(options.extraHeaders ?? {})) res.setHeader(name, value);
  await serveBlob(res, ctx, entry.blob, { contentType: options.contentType ?? entry.contentType, filename: options.filename, etag: false, cacheControl: false });
}

export function param(req: Request, name: string): string {
  const value = req.params[name]; if (Array.isArray(value)) return value[0] ?? ""; return value ?? "";
}
export function parseMetadata<T>(metadataJson: string): T | null {
  try { return JSON.parse(metadataJson) as T; } catch { return null; }
}
