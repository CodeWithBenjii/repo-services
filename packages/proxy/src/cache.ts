import { asc, eq, lt, sql } from "drizzle-orm";

import { collectToHashedFile, payloadTooLarge, type HashedFile } from "@repo-services/core";
import {
  packageBlobs,
  packageFiles,
  proxyCache,
  type BlobRow,
  type Db,
  type PackageStore,
} from "@repo-services/db";

export type CacheKind = "metadata" | "artifact";

export interface CacheSettings {
  metadataTtlMs: number;
  artifactTtlMs: number;
  maxEntryBytes: number;
  maxCacheBytes: number;
  tempDir: string;
}

export interface CacheEntry {
  key: string;
  url: string;
  status: number;
  contentType: string;
  headers: Record<string, string>;
  blob: BlobRow;
  size: number;
  createdAt: Date;
  expiresAt: Date;
  expired: boolean;
}

export interface CachePut {
  status: number;
  contentType?: string;
  headers: Record<string, string>;
  kind: CacheKind;
}

function parseHeaders(value: string): Record<string, string> {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const result: Record<string, string> = {};
      for (const [key, item] of Object.entries(parsed)) {
        if (typeof item === "string") result[key] = item;
      }
      return result;
    }
  } catch {
    // ignore malformed cache metadata
  }
  return {};
}

export class ProxyCache {
  constructor(
    private readonly db: Db,
    private readonly store: PackageStore,
    private readonly settings: CacheSettings,
  ) {}

  private ttlFor(kind: CacheKind): number {
    return kind === "artifact" ? this.settings.artifactTtlMs : this.settings.metadataTtlMs;
  }

  async get(key: string, options: { allowExpired?: boolean } = {}): Promise<CacheEntry | null> {
    const row = this.db
      .select({ entry: proxyCache, blob: packageBlobs })
      .from(proxyCache)
      .innerJoin(packageBlobs, eq(proxyCache.blobId, packageBlobs.id))
      .where(eq(proxyCache.key, key))
      .get();

    if (!row) return null;

    const expired = row.entry.expiresAt.getTime() <= Date.now();
    if (expired && !options.allowExpired) return null;

    if (!(await this.store.content.has(row.blob.hashSha256))) {
      this.db.delete(proxyCache).where(eq(proxyCache.key, key)).run();
      return null;
    }

    return {
      key: row.entry.key,
      url: row.entry.url,
      status: row.entry.status,
      contentType: row.entry.contentType ?? "application/octet-stream",
      headers: parseHeaders(row.entry.headersJson),
      blob: row.blob,
      size: row.entry.size,
      createdAt: row.entry.createdAt,
      expiresAt: row.entry.expiresAt,
      expired,
    };
  }

  async putBuffer(
    key: string,
    url: string,
    options: CachePut & { body: Buffer },
  ): Promise<CacheEntry> {
    if (options.body.length > this.settings.maxEntryBytes) {
      throw payloadTooLarge("upstream response is too large");
    }

    const hashed = await collectToHashedFile([options.body], this.settings.tempDir, {
      maxBytes: this.settings.maxEntryBytes,
    });

    return this.putFile(key, url, { ...options, hashed });
  }

  async putFile(
    key: string,
    url: string,
    options: CachePut & { hashed: HashedFile },
  ): Promise<CacheEntry> {
    if (options.hashed.size > this.settings.maxEntryBytes) {
      await options.hashed.dispose();
      throw payloadTooLarge("upstream response is too large");
    }

    const previous = this.db
      .select({ blobId: proxyCache.blobId })
      .from(proxyCache)
      .where(eq(proxyCache.key, key))
      .get();

    const blob = await this.store.saveBlob(options.hashed);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + this.ttlFor(options.kind));
    const headersJson = JSON.stringify(options.headers);
    const values = {
      key,
      url,
      status: options.status,
      contentType: options.contentType ?? "application/octet-stream",
      headersJson,
      blobId: blob.id,
      size: blob.size,
      createdAt: now,
      expiresAt,
    };

    this.db
      .insert(proxyCache)
      .values(values)
      .onConflictDoUpdate({
        target: proxyCache.key,
        set: {
          url: values.url,
          status: values.status,
          contentType: values.contentType,
          headersJson: values.headersJson,
          blobId: values.blobId,
          size: values.size,
          createdAt: values.createdAt,
          expiresAt: values.expiresAt,
        },
      })
      .run();

    if (previous && previous.blobId !== blob.id) {
      await this.deleteBlobIfUnreferenced(previous.blobId);
    }

    await this.enforceLimit(key);

    return {
      key,
      url,
      status: values.status,
      contentType: values.contentType,
      headers: options.headers,
      blob,
      size: blob.size,
      createdAt: now,
      expiresAt,
      expired: false,
    };
  }

  async purgeExpired(now = new Date()): Promise<number> {
    const expired = this.db
      .select({ key: proxyCache.key, blobId: proxyCache.blobId })
      .from(proxyCache)
      .where(lt(proxyCache.expiresAt, now))
      .all();

    if (expired.length === 0) return 0;

    this.db.delete(proxyCache).where(lt(proxyCache.expiresAt, now)).run();
    for (const blobId of new Set(expired.map((entry) => entry.blobId))) {
      await this.deleteBlobIfUnreferenced(blobId);
    }
    return expired.length;
  }

  async enforceLimit(protectedKey?: string): Promise<void> {
    const totalRow = this.db
      .select({ total: sql<number>`coalesce(sum(${proxyCache.size}), 0)` })
      .from(proxyCache)
      .get();
    let total = Number(totalRow?.total ?? 0);

    if (total <= this.settings.maxCacheBytes) return;

    const rows = this.db
      .select({ key: proxyCache.key, blobId: proxyCache.blobId, size: proxyCache.size })
      .from(proxyCache)
      .orderBy(asc(proxyCache.createdAt))
      .all();

    for (const row of rows) {
      if (total <= this.settings.maxCacheBytes) break;
      if (row.key === protectedKey) continue;
      this.db.delete(proxyCache).where(eq(proxyCache.key, row.key)).run();
      total -= row.size;
      await this.deleteBlobIfUnreferenced(row.blobId);
    }
  }

  private async deleteBlobIfUnreferenced(blobId: number): Promise<void> {
    const cacheRefs = this.db
      .select({ count: sql<number>`count(*)` })
      .from(proxyCache)
      .where(eq(proxyCache.blobId, blobId))
      .get();
    if (Number(cacheRefs?.count ?? 0) > 0) return;

    const fileRefs = this.db
      .select({ count: sql<number>`count(*)` })
      .from(packageFiles)
      .where(eq(packageFiles.blobId, blobId))
      .get();
    if (Number(fileRefs?.count ?? 0) > 0) return;

    const blob = this.store.getBlobById(blobId);
    if (!blob) return;

    this.db.delete(packageBlobs).where(eq(packageBlobs.id, blobId)).run();
    await this.store.content.delete(blob.hashSha256);
  }
}
