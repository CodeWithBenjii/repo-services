import type { Readable } from "node:stream";

import { badRequest } from "@repo-services/core";

export interface BlobRange {
  start: number;
  end: number;
}

export interface OpenBlobResult {
  stream: Readable;
  contentLength: number;
}

export interface BlobBackend {
  init(): Promise<void>;
  has(sha256: string): Promise<boolean>;
  size(sha256: string): Promise<number | null>;
  putFile(tempPath: string, sha256: string): Promise<void>;
  readFile(sha256: string): Promise<Buffer>;
  open(sha256: string, range?: BlobRange): Promise<OpenBlobResult>;
  delete(sha256: string): Promise<void>;
  localPath(sha256: string): string | null;
}

export const SHA256_PATTERN = /^[a-f0-9]{64}$/;

export function assertSha256(sha256: string): void {
  if (!SHA256_PATTERN.test(sha256)) throw badRequest("invalid blob hash");
}

export function isNotFoundError(error: unknown): boolean {
  const candidate = error as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return (
    candidate?.name === "NotFound" ||
    candidate?.name === "NoSuchKey" ||
    candidate?.Code === "NoSuchKey" ||
    candidate?.$metadata?.httpStatusCode === 404
  );
}
