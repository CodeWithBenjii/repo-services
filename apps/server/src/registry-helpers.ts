import type { BlobRow } from "@repo-services/db";
import type { CacheEntry } from "@repo-services/proxy";
import { serveFilePath, type ServeFileOptions } from "@repo-services/http";
import type { Request, Response } from "express";

import type { RegistryContext } from "./auth";

export function serveBlob(
  res: Response,
  ctx: RegistryContext,
  blob: BlobRow,
  options: ServeFileOptions = {},
): void {
  serveFilePath(res, ctx.content.blobPath(blob.hashSha256), options);
}

export interface ServeCacheOptions {
  filename?: string;
  contentType?: string;
  extraHeaders?: Record<string, string>;
}

export function serveCacheEntry(
  res: Response,
  ctx: RegistryContext,
  entry: CacheEntry,
  options: ServeCacheOptions = {},
): void {
  const etag = `"${entry.blob.hashSha256}"`;
  if (res.req.get("if-none-match") === etag) {
    res.status(304).end();
    return;
  }

  const remaining = Math.max(0, Math.floor((entry.expiresAt.getTime() - Date.now()) / 1000));
  res.setHeader("ETag", etag);
  res.setHeader("Cache-Control", `public, max-age=${remaining}`);

  for (const [name, value] of Object.entries(entry.headers)) {
    if (
      name === "content-type" ||
      name === "content-length" ||
      name === "cache-control" ||
      name === "etag" ||
      name === "last-modified"
    ) {
      continue;
    }
    res.setHeader(name, value);
  }
  for (const [name, value] of Object.entries(options.extraHeaders ?? {})) {
    res.setHeader(name, value);
  }

  serveBlob(res, ctx, entry.blob, {
    contentType: options.contentType ?? entry.contentType,
    filename: options.filename,
    etag: false,
    cacheControl: false,
  });
}

export function param(req: Request, name: string): string {
  const value = req.params[name];
  if (Array.isArray(value)) return value[0] ?? "";
  return value ?? "";
}

export function parseMetadata<T>(metadataJson: string): T | null {
  try {
    return JSON.parse(metadataJson) as T;
  } catch {
    return null;
  }
}
