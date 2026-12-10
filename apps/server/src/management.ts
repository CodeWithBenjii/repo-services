import { statfs } from "node:fs/promises";

import { safeEqual } from "@repo-services/core";
import {
  packageBlobs,
  packageFiles,
  packageProperties,
  packages,
  packageVersions,
  type Db,
} from "@repo-services/db";
import { and, asc, eq, gt, like, sql, type SQL } from "drizzle-orm";
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";

import type { RegistryContext } from "./auth";
import { REGISTRIES, type RegistryType } from "./observability";
import openapi from "../../../openapi.json" with { type: "json" };

const startedAt = new Date();
const serviceVersion = process.env.npm_package_version || "0.1.0";
const serviceCommit = process.env.SOURCE_COMMIT || process.env.GIT_COMMIT || "unknown";
const registryCapabilities: Record<RegistryType, string[]> = {
  npm: ["read", "publish", "delete", "dist-tags", "proxy"], cargo: ["read", "publish", "delete", "yank", "proxy"],
  helm: ["read", "publish", "delete", "proxy", "upload"], generic: ["read", "publish", "delete"], go: ["read", "publish", "delete", "proxy"],
  rubygems: ["read", "publish", "delete", "yank", "proxy"], swift: ["read", "publish", "delete", "proxy"], oci: ["read", "publish", "delete", "proxy", "upload"],
};

export function problem(req: Request, res: Response, status: number, title: string, code: string, detail?: string): void {
  res.status(status).type("application/problem+json").json({ type: "about:blank", title, status, detail, code, requestId: res.locals.requestId || req.get("x-request-id") || "unknown" });
}

function bearer(req: Request): string | null {
  const value = req.get("authorization");
  if (!value || !/^Bearer /i.test(value)) return null;
  const token = value.slice(7).trim();
  return token || null;
}

export function managementAccess(ctx: RegistryContext, administrator = false): RequestHandler {
  return (req, res, next) => {
    const token = bearer(req);
    const admin = token !== null && safeEqual(token, ctx.config.apiKey);
    const readOnly = token !== null && ctx.config.managementReadToken !== undefined && safeEqual(token, ctx.config.managementReadToken);
    if (!admin && !readOnly) {
      if (administrator) ctx.observability?.recordAudit({ timestamp: new Date(), requestId: res.locals.requestId || "unknown", action: `management.${req.method.toLowerCase()}`, result: "rejected", authenticated: false });
      problem(req, res, 401, "Authentication required", "unauthorized");
      return;
    }
    if (administrator && !admin) {
      ctx.observability?.recordAudit({ timestamp: new Date(), requestId: res.locals.requestId || "unknown", action: `management.${req.method.toLowerCase()}`, result: "rejected", authenticated: true });
      problem(req, res, 403, "Administrator access required", "forbidden");
      return;
    }
    res.locals.managementRole = admin ? "administrator" : "read-only";
    next();
  };
}

function asyncRoute(handler: (req: Request, res: Response, next: NextFunction) => unknown): RequestHandler {
  return (req, res, next) => { Promise.resolve(handler(req, res, next)).catch(next); };
}

function textQuery(req: Request, name: string): string | undefined {
  const value = req.query[name];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function integerQuery(req: Request, name: string, fallback: number, maximum = 100): number {
  const raw = textQuery(req, name);
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > maximum) throw new Error(`invalid ${name}`);
  return value;
}

function registryQuery(req: Request): string | undefined {
  const value = textQuery(req, "registry");
  if (value && !(REGISTRIES as readonly string[]).includes(value)) throw new Error("invalid registry");
  return value;
}

function dateQuery(req: Request, name: string, required: boolean): Date | undefined {
  const raw = textQuery(req, name);
  if (!raw) {
    if (required) throw new Error(`missing ${name}`);
    return undefined;
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(raw)) throw new Error(`invalid ${name}`);
  const value = new Date(raw);
  if (Number.isNaN(value.getTime())) throw new Error(`invalid ${name}`);
  return value;
}

function range(req: Request): { from: Date; to: Date; registry?: string } {
  const from = dateQuery(req, "from", true)!;
  const to = dateQuery(req, "to", true)!;
  if (from >= to || to.getTime() - from.getTime() > 366 * 24 * 60 * 60 * 1000) throw new Error("invalid time range");
  return { from, to, registry: registryQuery(req) };
}

function pageOptions(req: Request): { limit: number; cursor?: string } {
  return { limit: integerQuery(req, "limit", 50), cursor: textQuery(req, "cursor") };
}

function encodeCursor(id: number): string {
  return Buffer.from(JSON.stringify({ id })).toString("base64url");
}

function idCursor(req: Request): number | null {
  const raw = textQuery(req, "cursor");
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { id: number };
    if (!Number.isInteger(parsed.id) || parsed.id < 1) throw new Error("invalid");
    return parsed.id;
  } catch { throw new Error("invalid cursor"); }
}

function registryType(value: string): RegistryType {
  return value === "container" ? "oci" : value as RegistryType;
}

function cleanUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = ""; url.password = ""; url.search = ""; url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch { return "invalid"; }
}

function packageStats(db: Db, packageId: number): { versionCount: number; logicalBytes: number } {
  const row = db.select({ versionCount: sql<number>`count(*)` }).from(packageVersions).where(eq(packageVersions.packageId, packageId)).get();
  const bytes = db.select({ total: sql<number>`coalesce(sum(${packageBlobs.size}), 0)` }).from(packageFiles).innerJoin(packageBlobs, eq(packageBlobs.id, packageFiles.blobId)).innerJoin(packageVersions, eq(packageVersions.id, packageFiles.versionId)).where(eq(packageVersions.packageId, packageId)).get();
  return { versionCount: Number(row?.versionCount ?? 0), logicalBytes: Number(bytes?.total ?? 0) };
}

export async function storageSummary(ctx: RegistryContext): Promise<Record<string, unknown>> {
  const db = ctx.db;
  const totals = db.select({ packages: sql<number>`count(*)` }).from(packages).get();
  const versions = db.select({ count: sql<number>`count(*)` }).from(packageVersions).get();
  const files = db.select({ count: sql<number>`count(*)`, logical: sql<number>`coalesce(sum(${packageBlobs.size}), 0)` }).from(packageFiles).innerJoin(packageBlobs, eq(packageBlobs.id, packageFiles.blobId)).get();
  const blobs = db.select({ count: sql<number>`count(*)`, physical: sql<number>`coalesce(sum(${packageBlobs.size}), 0)` }).from(packageBlobs).get();
  const byRegistry = db.select({ type: packages.type, packages: sql<number>`count(distinct ${packages.id})`, versions: sql<number>`count(distinct ${packageVersions.id})`, logicalBytes: sql<number>`coalesce(sum(${packageBlobs.size}), 0)` }).from(packages).leftJoin(packageVersions, eq(packageVersions.packageId, packages.id)).leftJoin(packageFiles, eq(packageFiles.versionId, packageVersions.id)).leftJoin(packageBlobs, eq(packageBlobs.id, packageFiles.blobId)).groupBy(packages.type).all().map((row) => ({ ...row, registry: registryType(row.type) }));
  let temporaryUploadBytes = 0;
  try {
    const { readdir, stat } = await import("node:fs/promises");
    const entries = await readdir(ctx.config.uploadsDir);
    for (const entry of entries) temporaryUploadBytes += (await stat(`${ctx.config.uploadsDir}/${entry}`)).size;
  } catch { /* empty or unavailable upload directory */ }
  let filesystemFreeBytes: number | undefined;
  if (ctx.config.storage.driver === "fs") {
    try { filesystemFreeBytes = Number((await statfs(ctx.config.dataDir)).bavail) * Number((await statfs(ctx.config.dataDir)).bsize); } catch { /* optional operating-system statistic */ }
  }
  const logicalBytes = Number(files?.logical ?? 0);
  const physicalBytes = Number(blobs?.physical ?? 0);
  return {
    driver: ctx.config.storage.driver, packages: Number(totals?.packages ?? 0), versions: Number(versions?.count ?? 0), files: Number(files?.count ?? 0), blobs: Number(blobs?.count ?? 0),
    logicalBytes, physicalBytes, deduplicatedBytes: Math.max(0, logicalBytes - physicalBytes), temporaryUploadBytes, filesystemFreeBytes, byRegistry,
  };
}

export function createManagementRouter(ctx: RegistryContext): Router {
  const router = Router();
  const observability = ctx.observability!;
  const read = managementAccess(ctx);
  const admin = managementAccess(ctx, true);

  router.get("/openapi.json", (_req, res) => res.json(openapi));
  router.get("/status", read, asyncRoute(async (_req, res) => {
    let database: "ok" | "error" = "ok"; let storage: "ok" | "error" = "ok";
    try { ctx.db.select({ ok: sql<number>`1` }).from(sql`(select 1) as status_check`).get(); } catch { database = "error"; }
    try { await ctx.content.has("0".repeat(64)); } catch { storage = "error"; }
    res.json({ data: {
      service: "repo-services", version: serviceVersion, commit: serviceCommit, startedAt: startedAt.toISOString(), uptimeSeconds: Math.floor(process.uptime()), owner: ctx.config.owner,
      database: { status: database }, storage: { status: storage, driver: ctx.config.storage.driver }, proxyEnabled: ctx.config.proxy.enabled,
    } });
  }));
  router.get("/registries", read, (_req, res) => {
    const counts = ctx.db.select({ type: packages.type, count: sql<number>`count(*)` }).from(packages).groupBy(packages.type).all();
    const bases: Record<RegistryType, string> = { npm: "npm", cargo: "cargo", helm: "helm", generic: "generic", go: "go", rubygems: "rubygems", swift: "swift", oci: "/v2" };
    res.json({ data: REGISTRIES.map((id) => ({ id, basePath: id === "oci" ? "/v2" : `/api/packages/:owner/${bases[id]}`, capabilities: registryCapabilities[id], packageCount: counts.find((row) => registryType(row.type) === id)?.count ?? 0, readAuthenticationRequired: ctx.config.requireAuthForRead })) });
  });
  router.get("/packages", read, (req, res) => {
    const registry = registryQuery(req); const q = textQuery(req, "q"); const origin = textQuery(req, "origin"); const { limit } = pageOptions(req); const cursor = idCursor(req);
    if (origin && !["local", "proxy"].includes(origin)) throw new Error("invalid origin");
    if (origin === "proxy") { res.json({ data: [], page: { nextCursor: null } }); return; }
    const conditions: SQL[] = [];
    if (registry) conditions.push(eq(packages.type, registry === "oci" ? "container" : registry));
    if (q) conditions.push(like(packages.lowerName, `%${q.toLowerCase().replace(/[\\%_]/g, "\\$&")}%`));
    if (cursor) conditions.push(gt(packages.id, cursor));
    const rows = ctx.db.select().from(packages).where(and(...conditions)).orderBy(asc(packages.id)).limit(limit + 1).all();
    const page = rows.slice(0, limit);
    res.json({ data: page.map((row) => ({ ...row, registry: registryType(row.type), origin: "local", createdAt: row.createdAt.toISOString(), ...packageStats(ctx.db, row.id) })), page: { nextCursor: rows.length > limit ? encodeCursor(page[page.length - 1]!.id) : null } });
  });
  router.get("/packages/:packageId", read, (req, res) => {
    const id = Number(req.params.packageId); if (!Number.isInteger(id) || id < 1) throw new Error("invalid packageId");
    const row = ctx.db.select().from(packages).where(eq(packages.id, id)).get(); if (!row) { problem(req, res, 404, "Package not found", "not_found"); return; }
    res.json({ data: { ...row, registry: registryType(row.type), origin: "local", createdAt: row.createdAt.toISOString(), ...packageStats(ctx.db, row.id) } });
  });
  router.get("/packages/:packageId/versions", read, (req, res) => {
    const packageId = Number(req.params.packageId); if (!ctx.db.select({ id: packages.id }).from(packages).where(eq(packages.id, packageId)).get()) { problem(req, res, 404, "Package not found", "not_found"); return; }
    const { limit } = pageOptions(req); const cursor = idCursor(req); const conditions = [eq(packageVersions.packageId, packageId)]; if (cursor) conditions.push(gt(packageVersions.id, cursor));
    const rows = ctx.db.select().from(packageVersions).where(and(...conditions)).orderBy(asc(packageVersions.id)).limit(limit + 1).all(); const page = rows.slice(0, limit);
    res.json({ data: page.map((row) => ({ ...row, internal: row.isInternal, createdAt: row.createdAt.toISOString(), tags: ctx.db.select({ value: packageProperties.value }).from(packageProperties).where(and(eq(packageProperties.scope, "version"), eq(packageProperties.refId, row.id), eq(packageProperties.name, "tag"))).all().map((tag) => tag.value) })), page: { nextCursor: rows.length > limit ? encodeCursor(page[page.length - 1]!.id) : null } });
  });
  router.get("/packages/:packageId/files", read, (req, res) => {
    const packageId = Number(req.params.packageId); if (!ctx.db.select({ id: packages.id }).from(packages).where(eq(packages.id, packageId)).get()) { problem(req, res, 404, "Package not found", "not_found"); return; }
    const { limit } = pageOptions(req); const cursor = idCursor(req); const versionId = textQuery(req, "versionId") ? integerQuery(req, "versionId", 1, Number.MAX_SAFE_INTEGER) : undefined;
    const conditions = [eq(packageVersions.packageId, packageId)]; if (versionId) conditions.push(eq(packageFiles.versionId, versionId)); if (cursor) conditions.push(gt(packageFiles.id, cursor));
    const rows = ctx.db.select({ file: packageFiles, blob: packageBlobs }).from(packageFiles).innerJoin(packageVersions, eq(packageVersions.id, packageFiles.versionId)).innerJoin(packageBlobs, eq(packageBlobs.id, packageFiles.blobId)).where(and(...conditions)).orderBy(asc(packageFiles.id)).limit(limit + 1).all(); const page = rows.slice(0, limit);
    res.json({ data: page.map(({ file, blob }) => ({ id: file.id, versionId: file.versionId, name: file.name, size: blob.size, sha256: blob.hashSha256, lead: file.isLead, createdAt: file.createdAt.toISOString() })), page: { nextCursor: rows.length > limit ? encodeCursor(page[page.length - 1]!.file.id) : null } });
  });
  router.get("/packages/:packageId/activity", read, (req, res) => {
    const packageId = Number(req.params.packageId); if (!observability.analytics.packageExists(packageId)) { problem(req, res, 404, "Package not found", "not_found"); return; }
    const interval = textQuery(req, "interval"); if (!interval || !["hour", "day", "week", "month"].includes(interval)) throw new Error("invalid interval");
    res.json({ data: observability.analytics.timeseries({ ...range(req), packageId }, "downloads", interval) });
  });
  router.get("/storage/summary", read, asyncRoute(async (_req, res) => res.json({ data: await storageSummary(ctx) })));
  router.get("/upstreams", read, (_req, res) => {
    const proxy = ctx.config.proxy; const configured = [
      proxy.npm && { id: "npm", registry: "npm", url: proxy.npm.url }, proxy.cargo && { id: "cargo", registry: "cargo", url: proxy.cargo.indexUrl },
      proxy.goproxy && { id: "go", registry: "go", url: proxy.goproxy.url }, proxy.rubygems && { id: "rubygems", registry: "rubygems", url: proxy.rubygems.url },
      proxy.helm && { id: "helm", registry: "helm", url: proxy.helm.url }, proxy.swift && { id: "swift", registry: "swift", url: proxy.swift.url },
      proxy.container && { id: "oci", registry: "oci", url: proxy.container.url },
    ].filter(Boolean) as Array<{ id: string; registry: string; url: string }>;
    const health = observability.analytics.latestUpstreamHealth();
    res.json({ data: configured.map((upstream) => { const state = health.find((row) => row.upstreamId === upstream.id); const status = state ? (state.lastFailureAt && (!state.lastSuccessAt || state.lastFailureAt > state.lastSuccessAt) ? "degraded" : "healthy") : "unknown"; return { ...upstream, baseUrl: cleanUrl(upstream.url), enabled: proxy.enabled, status, lastSuccessAt: state?.lastSuccessAt ?? null, lastFailureAt: state?.lastFailureAt ?? null, url: undefined }; }) });
  });
  router.get("/cache/summary", read, (_req, res) => res.json({ data: ctx.proxy.summary() }));
  router.get("/cache/entries", read, (req, res) => {
    const expired = textQuery(req, "expired"); if (expired && !["true", "false"].includes(expired)) throw new Error("invalid expired");
    res.json(ctx.proxy.list({ ...pageOptions(req), registry: registryQuery(req), upstreamId: textQuery(req, "upstreamId"), expired: expired ? expired === "true" : undefined }));
  });
  router.delete("/cache/entries/:entryId", admin, asyncRoute(async (req, res) => {
    const entryId = req.params.entryId;
    let key: string; try { if (typeof entryId !== "string") throw new Error("invalid"); key = Buffer.from(entryId, "base64url").toString("utf8"); if (!key || Buffer.from(key).toString("base64url") !== entryId) throw new Error("invalid"); } catch { throw new Error("invalid entryId"); }
    await ctx.proxy.deleteEntry(key); observability.recordAudit({ timestamp: new Date(), requestId: res.locals.requestId, action: "cache.entry.delete", result: "success", authenticated: true });
    res.status(204).end();
  }));
  router.post("/cache/purge", admin, asyncRoute(async (req, res) => {
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
    if (body.registry !== undefined && !(REGISTRIES as readonly string[]).includes(String(body.registry))) throw new Error("invalid registry");
    if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") throw new Error("invalid dryRun");
    if (body.expiredOnly !== undefined && typeof body.expiredOnly !== "boolean") throw new Error("invalid expiredOnly");
    let olderThan: Date | undefined;
    if (body.olderThan !== undefined) { olderThan = new Date(String(body.olderThan)); if (Number.isNaN(olderThan.getTime())) throw new Error("invalid olderThan"); }
    const result = await ctx.proxy.purge({ registry: body.registry as string | undefined, upstreamId: body.upstreamId as string | undefined, expiredOnly: body.expiredOnly as boolean | undefined, olderThan, dryRun: body.dryRun !== false });
    observability.recordAudit({ timestamp: new Date(), requestId: res.locals.requestId, action: "cache.purge", registry: body.registry as string | undefined, result: "success", authenticated: true, detail: result.dryRun ? "dry-run" : "deleted" });
    res.json({ data: result });
  }));
  router.get("/analytics/overview", read, asyncRoute(async (req, res) => res.json({ data: { ...observability.analytics.overview(range(req)), storage: await storageSummary(ctx) } })));
  router.get("/analytics/timeseries", read, (req, res) => {
    const metric = textQuery(req, "metric"); const interval = textQuery(req, "interval");
    if (!metric || !["downloads", "bytes", "requests", "errors", "publishes", "cache_hits", "upstream_requests"].includes(metric)) throw new Error("invalid metric");
    if (!interval || !["hour", "day", "week", "month"].includes(interval)) throw new Error("invalid interval");
    const packageId = textQuery(req, "packageId") ? integerQuery(req, "packageId", 1, Number.MAX_SAFE_INTEGER) : undefined;
    const origin = textQuery(req, "origin");
    if (origin && !["local", "cache_fresh", "cache_stale", "upstream_live", "unknown"].includes(origin)) throw new Error("invalid origin");
    res.json({ data: observability.analytics.timeseries({ ...range(req), packageId, origin }, metric, interval) });
  });
  router.get("/analytics/top-packages", read, (req, res) => {
    const metric = textQuery(req, "metric"); if (!metric || !["downloads", "bytes", "errors"].includes(metric)) throw new Error("invalid metric");
    const origin = textQuery(req, "origin"); if (origin && !["local", "proxy"].includes(origin)) throw new Error("invalid origin");
    const filters = { ...range(req), origin };
    const rows = observability.analytics.topPackages(filters, metric, integerQuery(req, "limit", 20));
    res.json({ data: rows });
  });
  router.get("/analytics/upstreams", read, (req, res) => res.json({ data: observability.analytics.upstreams(range(req)) }));
  router.get("/analytics/clients", read, (req, res) => res.json({ data: observability.analytics.clients(range(req)) }));
  router.get("/events", read, (req, res) => {
    const resultFilter = textQuery(req, "result"); const kind = textQuery(req, "kind");
    if (resultFilter && !["success", "error", "aborted", "rejected"].includes(resultFilter)) throw new Error("invalid result");
    if (kind && !["metadata.fetch", "artifact.download", "package.publish", "package.delete", "version.yank", "version.unyank", "tag.update", "blob.upload", "manifest.fetch", "auth.verify"].includes(kind)) throw new Error("invalid kind");
    const result = observability.analytics.listUsage({ ...pageOptions(req), from: dateQuery(req, "from", false), to: dateQuery(req, "to", false), registry: registryQuery(req), result: resultFilter, kind });
    res.json({ data: result.data, page: { nextCursor: result.nextCursor } });
  });
  router.get("/audit-events", read, (req, res) => { const result = observability.analytics.listAudit({ ...pageOptions(req), from: dateQuery(req, "from", false), to: dateQuery(req, "to", false), registry: registryQuery(req) }); res.json({ data: result.data, page: { nextCursor: result.nextCursor } }); });
  router.get("/errors", read, (req, res) => { const result = observability.analytics.listErrors({ ...pageOptions(req), from: dateQuery(req, "from", false), to: dateQuery(req, "to", false), registry: registryQuery(req), upstreamId: textQuery(req, "upstreamId") }); res.json({ data: result.data, page: { nextCursor: result.nextCursor } }); });

  router.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) { next(error); return; }
    const message = error instanceof Error ? error.message : "management request failed";
    if (/^(invalid|missing)/.test(message)) { problem(req, res, 400, "Invalid request", "bad_request", message); return; }
    console.error(JSON.stringify({ level: "error", requestId: res.locals.requestId, message: "management request failed" }));
    problem(req, res, 500, "Internal server error", "internal_error");
  });
  return router;
}
