import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig } from "@repo-services/core";
import { AnalyticsStore, createDb, packageBlobs, packageFiles, packages, packageVersions, proxyCache, runMigrations, type Db, type PackageStore } from "@repo-services/db";
import { eq } from "drizzle-orm";
import { ProxyCache } from "@repo-services/proxy";
import type { ContentStore } from "@repo-services/storage";
import { connect, type AddressInfo } from "node:net";
import express from "express";

import { createApp } from "../src/app";
import { Observability } from "../src/observability";

let directory: string;
let db: Db;
let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
let baseUrl: string;
let analytics: AnalyticsStore;
let deletedBlobs: string[];

const adminHeaders = { authorization: "Bearer admin-secret" };
const readHeaders = { authorization: "Bearer read-secret" };

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "repo-services-control-plane-"));
  db = createDb(join(directory, "registry.db"));
  runMigrations(db);
  analytics = new AnalyticsStore(db);
  deletedBlobs = [];
  const content = {
    has: async () => true,
    delete: async (sha256: string) => { deletedBlobs.push(sha256); },
    localBlobPath: () => null,
  } as unknown as ContentStore;
  const store = {
    content,
    getBlobById: (id: number) => db.select().from(packageBlobs).where(eq(packageBlobs.id, id)).get(),
  } as unknown as PackageStore;
  const proxy = new ProxyCache(db, store, { metadataTtlMs: 600_000, artifactTtlMs: 604_800_000, maxEntryBytes: 1024 * 1024, maxCacheBytes: 5 * 1024 * 1024, tempDir: directory });
  const config = loadConfig({ API_KEY: "admin-secret", MANAGEMENT_READ_TOKEN: "read-secret", DATA_DIR: directory, DATABASE_PATH: join(directory, "registry.db") });
  const app = createApp({ config, db, store, content, proxy });
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(directory, { recursive: true, force: true });
});

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${baseUrl}${path}`, init);
}

describe("management authentication", () => {
  test("keeps health public and requires strict Bearer authentication", async () => {
    expect((await request("/healthz")).status).toBe(200);
    expect((await request("/api/manage/v1/status")).status).toBe(401);
    expect((await request("/api/manage/v1/status", { headers: { authorization: "admin-secret" } })).status).toBe(401);
    expect((await request("/api/manage/v1/status", { headers: { authorization: `Basic ${Buffer.from("admin:admin-secret").toString("base64")}` } })).status).toBe(401);
    expect((await request("/api/manage/v1/status", { headers: readHeaders })).status).toBe(200);
  });

  test("read-only credentials cannot mutate cache", async () => {
    const response = await request("/api/manage/v1/cache/purge", { method: "POST", headers: { ...readHeaders, "content-type": "application/json" }, body: "{}" });
    expect(response.status).toBe(403);
    expect(response.headers.get("content-type")).toContain("application/problem+json");
  });
});

describe("management API", () => {
  test("serves OpenAPI and readiness", async () => {
    const contract = await (await request("/api/manage/v1/openapi.json")).json() as any;
    expect(contract.openapi).toBe("3.1.0");
    expect((await request("/readyz")).status).toBe(200);
    expect((await request("/metrics", { headers: readHeaders })).text()).resolves.toContain("repo_services_http_requests_total");
  });

  test("paginates package inventory with stable IDs", async () => {
    const now = new Date();
    db.insert(packages).values([
      { owner: "admin", type: "npm", name: "alpha", lowerName: "alpha", createdAt: now },
      { owner: "admin", type: "npm", name: "beta", lowerName: "beta", createdAt: now },
    ]).run();
    const first = await (await request("/api/manage/v1/packages?limit=1", { headers: readHeaders })).json() as any;
    expect(first.data).toHaveLength(1);
    expect(first.page.nextCursor).toBeString();
    const second = await (await request(`/api/manage/v1/packages?limit=1&cursor=${encodeURIComponent(first.page.nextCursor)}`, { headers: readHeaders })).json() as any;
    expect(second.data[0].name).toBe("beta");
    expect((await request("/api/manage/v1/packages?cursor=broken", { headers: readHeaders })).status).toBe(400);
  });

  test("cache purge is dry-run by default and deletes only with explicit opt-in", async () => {
    const now = new Date();
    const blob = db.insert(packageBlobs).values({ size: 12, hashSha256: "a".repeat(64), hashSha512: "b", hashSha1: "c", hashMd5: "d", createdAt: now }).returning().get();
    db.insert(proxyCache).values({ key: "npm:metadata:alpha", url: "https://user:password@example.test/alpha?token=secret", status: 200, headersJson: "{}", blobId: blob.id, size: 12, createdAt: now, expiresAt: new Date(now.getTime() - 1000) }).run();
    const list = await (await request("/api/manage/v1/cache/entries", { headers: readHeaders })).json() as any;
    expect(JSON.stringify(list)).not.toContain("example.test");
    expect(JSON.stringify(list)).not.toContain("secret");
    const dryRun = await (await request("/api/manage/v1/cache/purge", { method: "POST", headers: { ...adminHeaders, "content-type": "application/json" }, body: JSON.stringify({ registry: "npm" }) })).json() as any;
    expect(dryRun.data).toEqual({ dryRun: true, matchedEntries: 1, purgedEntries: 0, reclaimableBytes: 12 });
    expect((await request("/api/manage/v1/cache/entries", { headers: readHeaders })).json()).resolves.toMatchObject({ data: [{ size: 12 }] });
    const purged = await (await request("/api/manage/v1/cache/purge", { method: "POST", headers: { ...adminHeaders, "content-type": "application/json" }, body: JSON.stringify({ registry: "npm", dryRun: false }) })).json() as any;
    expect(purged.data.purgedEntries).toBe(1);
    expect(deletedBlobs).toEqual(["a".repeat(64)]);
  });
});

describe("analytics accounting", () => {
  test("counts only completed GET artifact downloads", async () => {
    const from = new Date("2026-12-01T00:00:00Z");
    const base = { requestId: "test", eventType: "artifact.download", registry: "npm", origin: "local", status: 200, responseBytes: 100, bytesSent: 100, durationMs: 5, result: "success" } as const;
    analytics.recordUsage({ ...base, timestamp: from, completedDownload: true });
    analytics.recordUsage({ ...base, requestId: "head", timestamp: from, completedDownload: false, bytesSent: 0 });
    analytics.recordUsage({ ...base, requestId: "aborted", timestamp: from, completedDownload: false, result: "aborted", bytesSent: 20 });
    analytics.recordUsage({ ...base, requestId: "rejected", timestamp: from, completedDownload: false, status: 401, result: "rejected", bytesSent: 0 });
    const overview = analytics.overview({ from: new Date("2026-11-30T00:00:00Z"), to: new Date("2026-12-02T00:00:00Z") });
    expect(overview.downloads).toEqual({ local: 1, proxy: 0, total: 1 });
    expect(overview.bytesServed).toBe(100);
    expect(overview.requests).toBe(4);
    expect(overview.abortedTransfers).toBe(1);
  });

  test("event pagination and invalid cursors are deterministic", () => {
    const timestamp = new Date("2026-12-01T00:00:00Z");
    for (let index = 0; index < 3; index++) analytics.recordUsage({ timestamp, requestId: String(index), eventType: "metadata.fetch", registry: "npm", origin: "local", status: 200, responseBytes: 0, bytesSent: 0, durationMs: 1, result: "success", completedDownload: false });
    const first = analytics.listUsage({ limit: 2 });
    expect(first.data).toHaveLength(2);
    expect(first.nextCursor).toBeString();
    const second = analytics.listUsage({ limit: 2, cursor: first.nextCursor! });
    expect(second.data).toHaveLength(1);
    expect(() => analytics.listUsage({ limit: 2, cursor: "not-a-cursor" })).toThrow("invalid cursor");
  });

  test("HTTP instrumentation excludes HEAD, 304, rejection, and aborted artifact transfers", async () => {
    const observer = new Observability(db);
    const app = express();
    app.use(observer.middleware());
    app.get("/api/packages/admin/npm/alpha/-/alpha-1.0.0.tgz", (req, res) => {
      if (req.query.mode === "abort") { res.write("partial"); return; }
      if (req.query.mode === "not-modified") { res.status(304).end(); return; }
      if (req.query.mode === "reject") { res.status(403).end(); return; }
      res.send("artifact");
    });
    const httpServer = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => httpServer.once("listening", resolve));
    const origin = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
    const path = "/api/packages/admin/npm/alpha/-/alpha-1.0.0.tgz";
    try {
      await fetch(`${origin}${path}`, { headers: { "user-agent": "npm/10.9.0", "x-request-id": "http-get" } });
      await fetch(`${origin}${path}`, { method: "HEAD", headers: { "x-request-id": "http-head" } });
      await fetch(`${origin}${path}?mode=not-modified`, { headers: { "x-request-id": "http-304" } });
      await fetch(`${origin}${path}?mode=reject`, { headers: { "x-request-id": "http-403" } });
      await new Promise<void>((resolve, reject) => {
        const socket = connect((httpServer.address() as AddressInfo).port, "127.0.0.1", () => {
          socket.write(`GET ${path}?mode=abort HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Request-Id: http-abort\r\nConnection: close\r\n\r\n`);
        });
        socket.once("data", () => { socket.destroy(); resolve(); });
        socket.once("error", reject);
      });
      for (let attempt = 0; attempt < 50; attempt++) {
        if (observer.analytics.listUsage({ limit: 10 }).data.length === 5) break;
        await Bun.sleep(10);
      }
      const events = observer.analytics.listUsage({ limit: 10 }).data as Array<Record<string, unknown>>;
      expect(events).toHaveLength(5);
      const byId = new Map(events.map((event) => [event.requestId, event]));
      expect(byId.get("http-get")).toMatchObject({ completedDownload: true, result: "success", origin: "local", packageName: "alpha", clientFamily: "npm" });
      expect(byId.get("http-head")).toMatchObject({ completedDownload: false, result: "success" });
      expect(byId.get("http-304")).toMatchObject({ completedDownload: false, result: "success", status: 304 });
      expect(byId.get("http-403")).toMatchObject({ completedDownload: false, result: "rejected", status: 403 });
      expect(byId.get("http-abort")).toMatchObject({ completedDownload: false, result: "aborted" });
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  test("aggregates time series, clients, upstreams, and proxy rankings before limiting", () => {
    const timestamp = new Date("2026-12-01T10:15:00Z");
    const base = { timestamp, eventType: "artifact.download", registry: "npm", status: 200, responseBytes: 10, durationMs: 100, result: "success", completedDownload: true } as const;
    analytics.recordUsage({ ...base, requestId: "local", packageId: 1, packageName: "local-dominant", origin: "local", bytesSent: 1000, clientFamily: "npm" });
    analytics.recordUsage({ ...base, requestId: "proxy", packageName: "cached-proxy", origin: "cache_fresh", bytesSent: 100, clientFamily: "pnpm", cacheResult: "fresh", upstreamId: "npm", upstreamOutcome: "success", upstreamDurationMs: 25 });
    analytics.recordUsage({ ...base, requestId: "error", packageName: "cached-proxy", origin: "upstream_live", bytesSent: 0, clientFamily: "pnpm", completedDownload: false, result: "error", status: 502, upstreamId: "npm", upstreamOutcome: "timeout", upstreamDurationMs: 75 });
    const filters = { from: new Date("2026-12-01T00:00:00Z"), to: new Date("2026-12-02T00:00:00Z") };
    expect(analytics.timeseries(filters, "downloads", "hour")).toEqual([{ timestamp: "2026-12-01T10:00:00.000Z", value: 2 }]);
    expect(analytics.topPackages({ ...filters, origin: "proxy" }, "downloads", 1)).toMatchObject([{ packageName: "cached-proxy", downloads: 1 }]);
    expect(analytics.clients(filters)).toMatchObject([{ clientFamily: "pnpm", requests: 2, downloads: 1, bytes: 100 }, { clientFamily: "npm", requests: 1, downloads: 1, bytes: 1000 }]);
    expect(analytics.upstreams(filters)).toMatchObject([{ upstreamId: "npm", requests: 2, errors: 0, timeouts: 1, averageDurationMs: 50 }]);
  });
});

describe("cache safety", () => {
  test("purging a cache entry preserves blobs referenced by package files", async () => {
    const now = new Date();
    const blob = db.insert(packageBlobs).values({ size: 12, hashSha256: "e".repeat(64), hashSha512: "f", hashSha1: "0", hashMd5: "1", createdAt: now }).returning().get();
    const pkg = db.insert(packages).values({ owner: "admin", type: "npm", name: "shared", lowerName: "shared", createdAt: now }).returning().get();
    const version = db.insert(packageVersions).values({ packageId: pkg.id, version: "1.0.0", lowerVersion: "1.0.0", createdAt: now }).returning().get();
    db.insert(packageFiles).values({ versionId: version.id, blobId: blob.id, name: "shared.tgz", lowerName: "shared.tgz", createdAt: now }).run();
    db.insert(proxyCache).values({ key: "npm:package:shared", url: "https://example.test/shared", status: 200, headersJson: "{}", blobId: blob.id, size: 12, createdAt: now, expiresAt: new Date(now.getTime() + 1000) }).run();
    const response = await request("/api/manage/v1/cache/purge", { method: "POST", headers: { ...adminHeaders, "content-type": "application/json" }, body: JSON.stringify({ registry: "npm", dryRun: false }) });
    expect(response.status).toBe(200);
    expect(deletedBlobs).toEqual([]);
    expect(db.select().from(packageBlobs).where(eq(packageBlobs.id, blob.id)).get()).toBeDefined();
  });
});
