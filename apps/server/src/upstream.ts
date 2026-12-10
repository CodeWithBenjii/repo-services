import { readFile } from "node:fs/promises";

import { RegistryError, notFound } from "@repo-services/core";
import {
  fetchUpstreamBuffer,
  fetchUpstreamFile,
  type CacheEntry,
} from "@repo-services/proxy";
import type { Response } from "express";

import type { RegistryContext } from "./auth";
import { serveCacheEntry } from "./registry-helpers";

const METADATA_MAX_BYTES = 64 * 1024 * 1024;

export interface BufferProxyOptions {
  cacheKey: string;
  headers?: Record<string, string>;
  transform?: (body: Buffer, contentType: string) => Buffer | Promise<Buffer>;
  contentType?: string;
  maxBytes?: number;
}

export async function proxyBuffer(
  ctx: RegistryContext,
  url: string,
  options: BufferProxyOptions,
): Promise<CacheEntry> {
  const fresh = await ctx.proxy.get(options.cacheKey);
  if (fresh) return fresh;

  const stale = await ctx.proxy.get(options.cacheKey, { allowExpired: true });

  try {
    const result = await fetchUpstreamBuffer(url, {
      headers: options.headers,
      timeoutMs: ctx.config.proxy.timeoutMs,
      maxBytes: options.maxBytes ?? METADATA_MAX_BYTES,
    });

    if (result.status === 404) {
      if (stale) return stale;
      throw notFound("upstream package not found");
    }
    if (result.status < 200 || result.status >= 300) {
      if (stale) return stale;
      throw new RegistryError(`upstream responded with ${result.status}`, 502);
    }

    const contentType =
      options.contentType ?? result.headers["content-type"] ?? "application/octet-stream";
    const body = options.transform
      ? await options.transform(result.body, contentType)
      : result.body;

    return await ctx.proxy.putBuffer(options.cacheKey, url, {
      status: result.status,
      contentType,
      headers: result.headers,
      body,
      kind: "metadata",
    });
  } catch (error) {
    if (stale) return stale;
    throw error;
  }
}

export interface FileProxyOptions {
  cacheKey: string;
  filename?: string;
  headers?: Record<string, string>;
  maxBytes?: number;
  contentType?: string;
}

export async function proxyFile(
  ctx: RegistryContext,
  url: string,
  options: FileProxyOptions,
): Promise<CacheEntry> {
  const fresh = await ctx.proxy.get(options.cacheKey);
  if (fresh) return fresh;

  const stale = await ctx.proxy.get(options.cacheKey, { allowExpired: true });

  try {
    const result = await fetchUpstreamFile(url, {
      headers: options.headers,
      timeoutMs: ctx.config.proxy.timeoutMs,
      maxBytes: options.maxBytes ?? ctx.config.proxy.maxEntryBytes,
      tempDir: ctx.config.tempDir,
    });

    if (result.status === 404) {
      await result.hashed?.dispose();
      if (stale) return stale;
      throw notFound("upstream package not found");
    }
    if (result.status < 200 || result.status >= 300 || !result.hashed) {
      await result.hashed?.dispose();
      if (stale) return stale;
      throw new RegistryError(`upstream responded with ${result.status}`, 502);
    }

    return await ctx.proxy.putFile(options.cacheKey, url, {
      status: result.status,
      contentType:
        options.contentType ?? result.headers["content-type"] ?? "application/octet-stream",
      headers: result.headers,
      hashed: result.hashed,
      kind: "artifact",
    });
  } catch (error) {
    if (stale) return stale;
    throw error;
  }
}

export async function sendProxyBuffer(
  ctx: RegistryContext,
  res: Response,
  url: string,
  options: BufferProxyOptions,
): Promise<void> {
  serveCacheEntry(res, ctx, await proxyBuffer(ctx, url, options));
}

export async function sendProxyFile(
  ctx: RegistryContext,
  res: Response,
  url: string,
  options: FileProxyOptions,
): Promise<void> {
  serveCacheEntry(res, ctx, await proxyFile(ctx, url, options), {
    filename: options.filename,
  });
}

export async function readCacheBody(ctx: RegistryContext, entry: CacheEntry): Promise<Buffer> {
  return readFile(ctx.content.blobPath(entry.blob.hashSha256));
}

export function proxyTimeout(ctx: RegistryContext): number {
  return ctx.config.proxy.timeoutMs;
}
