import { RegistryError, notFound } from "@repo-services/core";
import { fetchUpstreamBuffer, fetchUpstreamFile, type CacheEntry } from "@repo-services/proxy";
import type { Response } from "express";

import type { RegistryContext } from "./auth";
import { cacheIdentity, proxyState, type ProxyRequestState } from "./observability";
import { serveCacheEntry } from "./registry-helpers";

const METADATA_MAX_BYTES = 64 * 1024 * 1024;
export interface BufferProxyOptions { cacheKey: string; headers?: Record<string, string>; transform?: (body: Buffer, contentType: string) => Buffer | Promise<Buffer>; contentType?: string; maxBytes?: number; }
export interface FileProxyOptions { cacheKey: string; filename?: string; headers?: Record<string, string>; maxBytes?: number; contentType?: string; }

function staleResponse(ctx: RegistryContext, state: ProxyRequestState, entry: CacheEntry): CacheEntry {
  ctx.observability?.stale(state); entry.origin = "cache_stale"; state.cacheResult = "stale"; return entry;
}

function timedOut(error: unknown): boolean {
  const candidate = error as { name?: string; message?: string; cause?: { name?: string } };
  return candidate?.name === "AbortError" || candidate?.cause?.name === "AbortError" || /aborted|timeout|timed out/i.test(candidate?.message ?? "");
}

export async function proxyBuffer(ctx: RegistryContext, url: string, options: BufferProxyOptions, suppliedState?: ProxyRequestState): Promise<CacheEntry> {
  const state = suppliedState ?? cacheIdentity(options.cacheKey, "metadata");
  const fresh = await ctx.proxy.get(options.cacheKey);
  if (fresh) { ctx.observability?.cacheLookup(state, "fresh"); fresh.origin = "cache_fresh"; return fresh; }
  ctx.observability?.cacheLookup(state, "miss");
  const stale = await ctx.proxy.get(options.cacheKey, { allowExpired: true });
  const started = Date.now();
  try {
    const result = await fetchUpstreamBuffer(url, { headers: options.headers, timeoutMs: ctx.config.proxy.timeoutMs, maxBytes: options.maxBytes ?? METADATA_MAX_BYTES });
    if (result.status === 404) { ctx.observability?.upstream(state, "error", Date.now() - started); if (stale) return staleResponse(ctx, state, stale); throw notFound("upstream package not found"); }
    if (result.status < 200 || result.status >= 300) { ctx.observability?.upstream(state, "error", Date.now() - started); if (stale) return staleResponse(ctx, state, stale); throw new RegistryError(`upstream responded with ${result.status}`, 502); }
    ctx.observability?.upstream(state, "success", Date.now() - started);
    const contentType = options.contentType ?? result.headers["content-type"] ?? "application/octet-stream";
    const body = options.transform ? await options.transform(result.body, contentType) : result.body;
    const entry = await ctx.proxy.putBuffer(options.cacheKey, url, { status: result.status, contentType, headers: result.headers, body, kind: "metadata" });
    state.origin = "upstream_live"; return entry;
  } catch (error) {
    if (!state.upstreamOutcome) ctx.observability?.upstream(state, timedOut(error) ? "timeout" : "error", Date.now() - started);
    if (stale) return staleResponse(ctx, state, stale);
    throw error;
  }
}

export async function proxyFile(ctx: RegistryContext, url: string, options: FileProxyOptions, suppliedState?: ProxyRequestState): Promise<CacheEntry> {
  const state = suppliedState ?? cacheIdentity(options.cacheKey, "artifact");
  const fresh = await ctx.proxy.get(options.cacheKey);
  if (fresh) { ctx.observability?.cacheLookup(state, "fresh"); fresh.origin = "cache_fresh"; return fresh; }
  ctx.observability?.cacheLookup(state, "miss");
  const stale = await ctx.proxy.get(options.cacheKey, { allowExpired: true });
  const started = Date.now();
  try {
    const result = await fetchUpstreamFile(url, { headers: options.headers, timeoutMs: ctx.config.proxy.timeoutMs, maxBytes: options.maxBytes ?? ctx.config.proxy.maxEntryBytes, tempDir: ctx.config.tempDir });
    if (result.status === 404) { await result.hashed?.dispose(); ctx.observability?.upstream(state, "error", Date.now() - started); if (stale) return staleResponse(ctx, state, stale); throw notFound("upstream package not found"); }
    if (result.status < 200 || result.status >= 300 || !result.hashed) { await result.hashed?.dispose(); ctx.observability?.upstream(state, "error", Date.now() - started); if (stale) return staleResponse(ctx, state, stale); throw new RegistryError(`upstream responded with ${result.status}`, 502); }
    ctx.observability?.upstream(state, "success", Date.now() - started);
    const entry = await ctx.proxy.putFile(options.cacheKey, url, { status: result.status, contentType: options.contentType ?? result.headers["content-type"], headers: result.headers, hashed: result.hashed, kind: "artifact" });
    state.origin = "upstream_live"; return entry;
  } catch (error) {
    if (!state.upstreamOutcome) ctx.observability?.upstream(state, timedOut(error) ? "timeout" : "error", Date.now() - started);
    if (stale) return staleResponse(ctx, state, stale);
    throw error;
  }
}

export async function sendProxyBuffer(ctx: RegistryContext, res: Response, url: string, options: BufferProxyOptions): Promise<void> {
  const state = proxyState(res, options.cacheKey, "metadata");
  await serveCacheEntry(res, ctx, await proxyBuffer(ctx, url, options, state));
}
export async function sendProxyFile(ctx: RegistryContext, res: Response, url: string, options: FileProxyOptions): Promise<void> {
  const state = proxyState(res, options.cacheKey, "artifact");
  await serveCacheEntry(res, ctx, await proxyFile(ctx, url, options, state), { filename: options.filename });
}
export async function readCacheBody(ctx: RegistryContext, entry: CacheEntry): Promise<Buffer> { return ctx.content.readBlob(entry.blob.hashSha256); }
export function proxyTimeout(ctx: RegistryContext): number { return ctx.config.proxy.timeoutMs; }
