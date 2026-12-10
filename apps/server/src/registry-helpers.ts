import type { BlobRow } from "@repo-services/db";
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
