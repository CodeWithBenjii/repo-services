import { asc, eq, lt, sql } from "drizzle-orm";

import { collectToHashedFile, payloadTooLarge, type HashedFile } from "@repo-services/core";
import { packageBlobs, packageFiles, proxyCache, type BlobRow, type Db, type PackageStore } from "@repo-services/db";

export type CacheKind = "metadata" | "artifact";
export interface CacheSettings { metadataTtlMs: number; artifactTtlMs: number; maxEntryBytes: number; maxCacheBytes: number; tempDir: string; }
export interface CacheEntry {
  key: string; url: string; status: number; contentType: string; headers: Record<string, string>; blob: BlobRow; size: number;
  createdAt: Date; expiresAt: Date; expired: boolean; origin?: "cache_fresh" | "cache_stale" | "upstream_live"; upstreamId?: string; registry?: string;
}
export interface CachePut { status: number; contentType?: string; headers: Record<string, string>; kind: CacheKind; }
export interface CacheListOptions { limit: number; cursor?: string; registry?: string; upstreamId?: string; expired?: boolean; }
export interface CachePurgeOptions { registry?: string; upstreamId?: string; expiredOnly?: boolean; olderThan?: Date; dryRun: boolean; }

function parseHeaders(value: string): Record<string, string> {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const result: Record<string, string> = {};
      for (const [key, item] of Object.entries(parsed)) if (typeof item === "string") result[key] = item;
      return result;
    }
  } catch { /* ignore malformed cache metadata */ }
  return {};
}

function identity(key: string): { registry: string; upstreamId: string; kind: CacheKind } {
  const [rawRegistry = "unknown", rawKind = "metadata"] = key.split(":");
  const registry = rawRegistry === "container" ? "oci" : rawRegistry;
  const artifactKinds = new Set(["artifact", "crate", "chart", "prov", "gem", "zip", "blob", "package", "file"]);
  return { registry, upstreamId: registry, kind: artifactKinds.has(rawKind) ? "artifact" : "metadata" };
}

function encode(value: string): string { return Buffer.from(value).toString("base64url"); }
function decode(value: string | undefined): string | null {
  if (!value) return null;
  try { const decoded = Buffer.from(value, "base64url").toString("utf8"); if (!decoded || encode(decoded) !== value) throw new Error("invalid"); return decoded; }
  catch { throw new Error("invalid cursor"); }
}

export class ProxyCache {
  constructor(private readonly db: Db, private readonly store: PackageStore, private readonly settings: CacheSettings) {}
  private ttlFor(kind: CacheKind): number { return kind === "artifact" ? this.settings.artifactTtlMs : this.settings.metadataTtlMs; }

  async get(key: string, options: { allowExpired?: boolean } = {}): Promise<CacheEntry | null> {
    const row = this.db.select({ entry: proxyCache, blob: packageBlobs }).from(proxyCache).innerJoin(packageBlobs, eq(proxyCache.blobId, packageBlobs.id)).where(eq(proxyCache.key, key)).get();
    if (!row) return null;
    const expired = row.entry.expiresAt.getTime() <= Date.now();
    if (expired && !options.allowExpired) return null;
    if (!(await this.store.content.has(row.blob.hashSha256))) { this.db.delete(proxyCache).where(eq(proxyCache.key, key)).run(); return null; }
    return {
      key: row.entry.key, url: row.entry.url, status: row.entry.status, contentType: row.entry.contentType ?? "application/octet-stream",
      headers: parseHeaders(row.entry.headersJson), blob: row.blob, size: row.entry.size, createdAt: row.entry.createdAt, expiresAt: row.entry.expiresAt, expired,
      ...identity(key),
    };
  }

  async putBuffer(key: string, url: string, options: CachePut & { body: Buffer }): Promise<CacheEntry> {
    if (options.body.length > this.settings.maxEntryBytes) throw payloadTooLarge("upstream response is too large");
    const hashed = await collectToHashedFile([options.body], this.settings.tempDir, { maxBytes: this.settings.maxEntryBytes });
    return this.putFile(key, url, { ...options, hashed });
  }

  async putFile(key: string, url: string, options: CachePut & { hashed: HashedFile }): Promise<CacheEntry> {
    if (options.hashed.size > this.settings.maxEntryBytes) { await options.hashed.dispose(); throw payloadTooLarge("upstream response is too large"); }
    const previous = this.db.select({ blobId: proxyCache.blobId }).from(proxyCache).where(eq(proxyCache.key, key)).get();
    const blob = await this.store.saveBlob(options.hashed);
    const now = new Date(); const expiresAt = new Date(now.getTime() + this.ttlFor(options.kind)); const headersJson = JSON.stringify(options.headers);
    const values = { key, url, status: options.status, contentType: options.contentType ?? "application/octet-stream", headersJson, blobId: blob.id, size: blob.size, createdAt: now, expiresAt };
    this.db.insert(proxyCache).values(values).onConflictDoUpdate({ target: proxyCache.key, set: { url: values.url, status: values.status, contentType: values.contentType, headersJson: values.headersJson, blobId: values.blobId, size: values.size, createdAt: values.createdAt, expiresAt: values.expiresAt } }).run();
    if (previous && previous.blobId !== blob.id) await this.deleteBlobIfUnreferenced(previous.blobId);
    await this.enforceLimit(key);
    return { key, url, status: values.status, contentType: values.contentType, headers: options.headers, blob, size: blob.size, createdAt: now, expiresAt, expired: false, origin: "upstream_live", ...identity(key) };
  }

  summary(): Record<string, unknown> {
    const rows = this.db.select().from(proxyCache).all(); const groups = new Map<string, { registry: string; entries: number; bytes: number }>();
    const kinds = new Map<string, { registry: string; kind: CacheKind; entries: number; bytes: number }>();
    let bytes = 0; let expiredEntries = 0;
    for (const row of rows) {
      const id = identity(row.key); const group = groups.get(id.registry) ?? { registry: id.registry, entries: 0, bytes: 0 };
      const kindKey = `${id.registry}:${id.kind}`; const kind = kinds.get(kindKey) ?? { registry: id.registry, kind: id.kind, entries: 0, bytes: 0 };
      group.entries++; group.bytes += row.size; groups.set(id.registry, group); kind.entries++; kind.bytes += row.size; kinds.set(kindKey, kind);
      bytes += row.size; if (row.expiresAt.getTime() <= Date.now()) expiredEntries++;
    }
    return { entries: rows.length, bytes, expiredEntries, maxBytes: this.settings.maxCacheBytes, byRegistry: [...groups.values()], byKind: [...kinds.values()] };
  }

  list(options: CacheListOptions): { data: unknown[]; page: { nextCursor: string | null } } {
    const cursor = decode(options.cursor); const now = Date.now();
    const rows = this.db.select().from(proxyCache).orderBy(asc(proxyCache.key)).all().filter((row) => {
      const id = identity(row.key);
      return (!options.registry || id.registry === options.registry) && (!options.upstreamId || id.upstreamId === options.upstreamId) &&
        (options.expired === undefined || (row.expiresAt.getTime() <= now) === options.expired) && (!cursor || row.key > cursor);
    });
    const page = rows.slice(0, options.limit);
    return { data: page.map((row) => { const id = identity(row.key); return { id: encode(row.key), registry: id.registry, upstreamId: id.upstreamId, kind: id.kind, size: row.size, status: row.status, contentType: row.contentType ?? undefined, createdAt: row.createdAt.toISOString(), expiresAt: row.expiresAt.toISOString(), expired: row.expiresAt.getTime() <= now }; }), page: { nextCursor: rows.length > options.limit ? encode(page[page.length - 1]!.key) : null } };
  }

  async deleteEntry(key: string): Promise<boolean> {
    const row = this.db.select({ blobId: proxyCache.blobId }).from(proxyCache).where(eq(proxyCache.key, key)).get();
    if (!row) return false;
    this.db.delete(proxyCache).where(eq(proxyCache.key, key)).run();
    await this.deleteBlobIfUnreferenced(row.blobId);
    return true;
  }

  async purge(options: CachePurgeOptions): Promise<{ dryRun: boolean; matchedEntries: number; purgedEntries: number; reclaimableBytes: number }> {
    const now = Date.now();
    const rows = this.db.select().from(proxyCache).all().filter((row) => {
      const id = identity(row.key);
      return (!options.registry || id.registry === options.registry) && (!options.upstreamId || id.upstreamId === options.upstreamId) &&
        (!options.expiredOnly || row.expiresAt.getTime() <= now) && (!options.olderThan || row.createdAt < options.olderThan);
    });
    const result = { dryRun: options.dryRun, matchedEntries: rows.length, purgedEntries: 0, reclaimableBytes: rows.reduce((total, row) => total + row.size, 0) };
    if (options.dryRun) return result;
    for (const row of rows) if (await this.deleteEntry(row.key)) result.purgedEntries++;
    return result;
  }

  async purgeExpired(now = new Date()): Promise<number> {
    const expired = this.db.select({ key: proxyCache.key, blobId: proxyCache.blobId }).from(proxyCache).where(lt(proxyCache.expiresAt, now)).all();
    if (expired.length === 0) return 0;
    this.db.delete(proxyCache).where(lt(proxyCache.expiresAt, now)).run();
    for (const blobId of new Set(expired.map((entry) => entry.blobId))) await this.deleteBlobIfUnreferenced(blobId);
    return expired.length;
  }

  async enforceLimit(protectedKey?: string): Promise<void> {
    const totalRow = this.db.select({ total: sql<number>`coalesce(sum(${proxyCache.size}), 0)` }).from(proxyCache).get();
    let total = Number(totalRow?.total ?? 0); if (total <= this.settings.maxCacheBytes) return;
    const rows = this.db.select({ key: proxyCache.key, blobId: proxyCache.blobId, size: proxyCache.size }).from(proxyCache).orderBy(asc(proxyCache.createdAt)).all();
    for (const row of rows) {
      if (total <= this.settings.maxCacheBytes) break; if (row.key === protectedKey) continue;
      this.db.delete(proxyCache).where(eq(proxyCache.key, row.key)).run(); total -= row.size; await this.deleteBlobIfUnreferenced(row.blobId);
    }
  }

  private async deleteBlobIfUnreferenced(blobId: number): Promise<void> {
    const cacheRefs = this.db.select({ count: sql<number>`count(*)` }).from(proxyCache).where(eq(proxyCache.blobId, blobId)).get();
    if (Number(cacheRefs?.count ?? 0) > 0) return;
    const fileRefs = this.db.select({ count: sql<number>`count(*)` }).from(packageFiles).where(eq(packageFiles.blobId, blobId)).get();
    if (Number(fileRefs?.count ?? 0) > 0) return;
    const blob = this.store.getBlobById(blobId); if (!blob) return;
    this.db.delete(packageBlobs).where(eq(packageBlobs.id, blobId)).run(); await this.store.content.delete(blob.hashSha256);
  }
}
