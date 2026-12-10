import { and, asc, desc, eq, gt, gte, lt, ne, or, sql, type SQL } from "drizzle-orm";

import type { Db } from "./client";
import {
  analyticsDaily,
  auditEvents,
  errorEvents,
  packages,
  usageEvents,
  type NewAuditEvent,
  type NewErrorEvent,
  type NewUsageEvent,
} from "./schema";

export interface PageOptions {
  limit: number;
  cursor?: string;
}

export interface EventFilters extends PageOptions {
  from?: Date;
  to?: Date;
  registry?: string;
  result?: string;
  kind?: string;
  upstreamId?: string;
}

export interface AnalyticsFilters {
  from: Date;
  to: Date;
  registry?: string;
  packageId?: number;
  origin?: string;
}

function number(value: unknown): number {
  return Number(value ?? 0);
}

function cursorFor(row: { timestamp: Date; id: number }): string {
  return Buffer.from(JSON.stringify({ timestamp: row.timestamp.toISOString(), id: row.id })).toString("base64url");
}

function readCursor(value: string | undefined): { timestamp: Date; id: number } | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as { timestamp: string; id: number };
    const timestamp = new Date(parsed.timestamp);
    if (!Number.isInteger(parsed.id) || parsed.id < 1 || Number.isNaN(timestamp.getTime())) throw new Error("invalid");
    return { timestamp, id: parsed.id };
  } catch {
    throw new Error("invalid cursor");
  }
}

function eventWhere(filters: EventFilters): SQL[] {
  const conditions: SQL[] = [];
  if (filters.from) conditions.push(gte(usageEvents.timestamp, filters.from));
  if (filters.to) conditions.push(lt(usageEvents.timestamp, filters.to));
  if (filters.registry) conditions.push(eq(usageEvents.registry, filters.registry));
  if (filters.result) conditions.push(eq(usageEvents.result, filters.result));
  if (filters.kind) conditions.push(eq(usageEvents.eventType, filters.kind));
  if (filters.upstreamId) conditions.push(eq(usageEvents.upstreamId, filters.upstreamId));
  const cursor = readCursor(filters.cursor);
  if (cursor) {
    conditions.push(or(lt(usageEvents.timestamp, cursor.timestamp), and(eq(usageEvents.timestamp, cursor.timestamp), lt(usageEvents.id, cursor.id)))!);
  }
  return conditions;
}

function analyticsWhere(filters: AnalyticsFilters): SQL[] {
  const conditions = [gte(usageEvents.timestamp, filters.from), lt(usageEvents.timestamp, filters.to)];
  if (filters.registry) conditions.push(eq(usageEvents.registry, filters.registry));
  if (filters.packageId !== undefined) conditions.push(eq(usageEvents.packageId, filters.packageId));
  if (filters.origin === "proxy") conditions.push(ne(usageEvents.origin, "local"));
  else if (filters.origin) conditions.push(eq(usageEvents.origin, filters.origin));
  return conditions;
}

function bucketExpression(interval: string): SQL {
  const modifier = interval === "week" ? `, 'weekday 0', '-6 days'` : "";
  const format = interval === "hour" ? "%Y-%m-%dT%H:00:00.000Z" : interval === "month" ? "%Y-%m-01T00:00:00.000Z" : "%Y-%m-%dT00:00:00.000Z";
  return sql<string>`strftime(${format}, ${usageEvents.timestamp} / 1000, 'unixepoch'${sql.raw(modifier)})`;
}

export class AnalyticsStore {
  constructor(private readonly db: Db) {}

  recordUsage(event: NewUsageEvent): void {
    this.db.insert(usageEvents).values(event).run();
    const timestamp = event.timestamp instanceof Date ? event.timestamp : new Date(event.timestamp);
    const day = timestamp.toISOString().slice(0, 10);
    this.db.insert(analyticsDaily).values({
      day,
      registry: event.registry,
      eventType: event.eventType,
      origin: event.origin ?? "unknown",
      clientFamily: event.clientFamily ?? "unknown",
      upstreamId: event.upstreamId ?? "",
      requests: 1,
      downloads: event.completedDownload ? 1 : 0,
      errors: event.result === "error" ? 1 : 0,
      aborted: event.result === "aborted" ? 1 : 0,
      bytes: event.bytesSent ?? 0,
      durationMs: event.durationMs ?? 0,
    }).onConflictDoUpdate({
      target: [analyticsDaily.day, analyticsDaily.registry, analyticsDaily.eventType, analyticsDaily.origin, analyticsDaily.clientFamily, analyticsDaily.upstreamId],
      set: {
        requests: sql`${analyticsDaily.requests} + 1`,
        downloads: sql`${analyticsDaily.downloads} + ${event.completedDownload ? 1 : 0}`,
        errors: sql`${analyticsDaily.errors} + ${event.result === "error" ? 1 : 0}`,
        aborted: sql`${analyticsDaily.aborted} + ${event.result === "aborted" ? 1 : 0}`,
        bytes: sql`${analyticsDaily.bytes} + ${event.bytesSent ?? 0}`,
        durationMs: sql`${analyticsDaily.durationMs} + ${event.durationMs ?? 0}`,
      },
    }).run();
  }

  recordAudit(event: NewAuditEvent): void {
    this.db.insert(auditEvents).values(event).run();
  }

  recordError(event: NewErrorEvent): void {
    this.db.insert(errorEvents).values(event).run();
  }

  listUsage(filters: EventFilters): { data: unknown[]; nextCursor: string | null } {
    const rows = this.db.select().from(usageEvents).where(and(...eventWhere(filters))).orderBy(desc(usageEvents.timestamp), desc(usageEvents.id)).limit(filters.limit + 1).all();
    const page = rows.slice(0, filters.limit);
    return { data: page.map((row) => ({ ...row, timestamp: row.timestamp.toISOString() })), nextCursor: rows.length > filters.limit ? cursorFor(page[page.length - 1]!) : null };
  }

  listAudit(filters: EventFilters): { data: unknown[]; nextCursor: string | null } {
    const conditions: SQL[] = [];
    if (filters.from) conditions.push(gte(auditEvents.timestamp, filters.from));
    if (filters.to) conditions.push(lt(auditEvents.timestamp, filters.to));
    if (filters.registry) conditions.push(eq(auditEvents.registry, filters.registry));
    const cursor = readCursor(filters.cursor);
    if (cursor) conditions.push(or(lt(auditEvents.timestamp, cursor.timestamp), and(eq(auditEvents.timestamp, cursor.timestamp), lt(auditEvents.id, cursor.id)))!);
    const rows = this.db.select().from(auditEvents).where(and(...conditions)).orderBy(desc(auditEvents.timestamp), desc(auditEvents.id)).limit(filters.limit + 1).all();
    const page = rows.slice(0, filters.limit);
    return { data: page.map((row) => ({ ...row, timestamp: row.timestamp.toISOString() })), nextCursor: rows.length > filters.limit ? cursorFor(page[page.length - 1]!) : null };
  }

  listErrors(filters: EventFilters): { data: unknown[]; nextCursor: string | null } {
    const conditions: SQL[] = [];
    if (filters.from) conditions.push(gte(errorEvents.timestamp, filters.from));
    if (filters.to) conditions.push(lt(errorEvents.timestamp, filters.to));
    if (filters.registry) conditions.push(eq(errorEvents.registry, filters.registry));
    if (filters.upstreamId) conditions.push(eq(errorEvents.upstreamId, filters.upstreamId));
    const cursor = readCursor(filters.cursor);
    if (cursor) conditions.push(or(lt(errorEvents.timestamp, cursor.timestamp), and(eq(errorEvents.timestamp, cursor.timestamp), lt(errorEvents.id, cursor.id)))!);
    const rows = this.db.select().from(errorEvents).where(and(...conditions)).orderBy(desc(errorEvents.timestamp), desc(errorEvents.id)).limit(filters.limit + 1).all();
    const page = rows.slice(0, filters.limit);
    return { data: page.map((row) => ({ ...row, timestamp: row.timestamp.toISOString() })), nextCursor: rows.length > filters.limit ? cursorFor(page[page.length - 1]!) : null };
  }

  overview(filters: AnalyticsFilters): Record<string, unknown> {
    const where = and(...analyticsWhere(filters));
    const row = this.db.select({
      localDownloads: sql<number>`coalesce(sum(case when ${usageEvents.completedDownload} and ${usageEvents.origin} = 'local' then 1 else 0 end), 0)`,
      proxyDownloads: sql<number>`coalesce(sum(case when ${usageEvents.completedDownload} and ${usageEvents.origin} != 'local' then 1 else 0 end), 0)`,
      downloads: sql<number>`coalesce(sum(case when ${usageEvents.completedDownload} then 1 else 0 end), 0)`,
      bytes: sql<number>`coalesce(sum(case when ${usageEvents.completedDownload} then ${usageEvents.bytesSent} else 0 end), 0)`,
      requests: sql<number>`count(*)`,
      errors: sql<number>`coalesce(sum(case when ${usageEvents.result} = 'error' then 1 else 0 end), 0)`,
      aborted: sql<number>`coalesce(sum(case when ${usageEvents.result} = 'aborted' then 1 else 0 end), 0)`,
      publishes: sql<number>`coalesce(sum(case when ${usageEvents.eventType} = 'package.publish' and ${usageEvents.result} = 'success' then 1 else 0 end), 0)`,
      fresh: sql<number>`coalesce(sum(case when ${usageEvents.cacheResult} = 'fresh' then 1 else 0 end), 0)`,
      stale: sql<number>`coalesce(sum(case when ${usageEvents.cacheResult} = 'stale' then 1 else 0 end), 0)`,
      misses: sql<number>`coalesce(sum(case when ${usageEvents.cacheResult} = 'miss' then 1 else 0 end), 0)`,
      upstreamRequests: sql<number>`coalesce(sum(case when ${usageEvents.upstreamOutcome} is not null then 1 else 0 end), 0)`,
      upstreamErrors: sql<number>`coalesce(sum(case when ${usageEvents.upstreamOutcome} = 'error' then 1 else 0 end), 0)`,
      upstreamTimeouts: sql<number>`coalesce(sum(case when ${usageEvents.upstreamOutcome} = 'timeout' then 1 else 0 end), 0)`,
    }).from(usageEvents).where(where).get();
    return {
      from: filters.from.toISOString(), to: filters.to.toISOString(),
      downloads: { local: number(row?.localDownloads), proxy: number(row?.proxyDownloads), total: number(row?.downloads) },
      bytesServed: number(row?.bytes), requests: number(row?.requests), errors: number(row?.errors), abortedTransfers: number(row?.aborted), publishes: number(row?.publishes),
      cache: { freshHits: number(row?.fresh), staleHits: number(row?.stale), misses: number(row?.misses) },
      upstreams: { requests: number(row?.upstreamRequests), errors: number(row?.upstreamErrors), timeouts: number(row?.upstreamTimeouts) },
    };
  }

  timeseries(filters: AnalyticsFilters, metric: string, interval: string): Array<{ timestamp: string; value: number }> {
    const metricExpression = metric === "bytes" ? sql`coalesce(sum(case when ${usageEvents.completedDownload} then ${usageEvents.bytesSent} else 0 end), 0)` :
      metric === "downloads" ? sql`coalesce(sum(case when ${usageEvents.completedDownload} then 1 else 0 end), 0)` :
      metric === "errors" ? sql`coalesce(sum(case when ${usageEvents.result} = 'error' then 1 else 0 end), 0)` :
      metric === "publishes" ? sql`coalesce(sum(case when ${usageEvents.eventType} = 'package.publish' and ${usageEvents.result} = 'success' then 1 else 0 end), 0)` :
      metric === "cache_hits" ? sql`coalesce(sum(case when ${usageEvents.cacheResult} in ('fresh', 'stale') then 1 else 0 end), 0)` :
      metric === "upstream_requests" ? sql`coalesce(sum(case when ${usageEvents.upstreamOutcome} is not null then 1 else 0 end), 0)` : sql`count(*)`;
    const bucket = bucketExpression(interval);
    return this.db.select({ timestamp: bucket, value: metricExpression }).from(usageEvents).where(and(...analyticsWhere(filters))).groupBy(bucket).orderBy(asc(bucket)).all().map((row) => ({ timestamp: String(row.timestamp), value: number(row.value) }));
  }

  topPackages(filters: AnalyticsFilters, metric: string, limit: number): unknown[] {
    const value = metric === "bytes" ? sql<number>`coalesce(sum(case when ${usageEvents.completedDownload} then ${usageEvents.bytesSent} else 0 end), 0)` : metric === "errors" ? sql<number>`coalesce(sum(case when ${usageEvents.result} = 'error' then 1 else 0 end), 0)` : sql<number>`coalesce(sum(case when ${usageEvents.completedDownload} then 1 else 0 end), 0)`;
    return this.db.select({
      packageId: usageEvents.packageId, registry: usageEvents.registry, packageName: usageEvents.packageName,
      downloads: sql<number>`coalesce(sum(case when ${usageEvents.completedDownload} then 1 else 0 end), 0)`,
      bytes: sql<number>`coalesce(sum(case when ${usageEvents.completedDownload} then ${usageEvents.bytesSent} else 0 end), 0)`,
      errors: sql<number>`coalesce(sum(case when ${usageEvents.result} = 'error' then 1 else 0 end), 0)`, value,
    }).from(usageEvents).where(and(...analyticsWhere(filters))).groupBy(usageEvents.packageId, usageEvents.registry, usageEvents.packageName).orderBy(desc(value)).limit(limit).all().map((row) => ({ ...row, packageName: row.packageName ?? "unknown", origin: row.packageId === null ? "proxy" : "local" }));
  }

  upstreams(filters: AnalyticsFilters): unknown[] {
    return this.db.select({
      upstreamId: usageEvents.upstreamId, registry: usageEvents.registry,
      requests: sql<number>`coalesce(sum(case when ${usageEvents.upstreamOutcome} is not null then 1 else 0 end), 0)`,
      errors: sql<number>`coalesce(sum(case when ${usageEvents.upstreamOutcome} = 'error' then 1 else 0 end), 0)`,
      timeouts: sql<number>`coalesce(sum(case when ${usageEvents.upstreamOutcome} = 'timeout' then 1 else 0 end), 0)`,
      staleResponses: sql<number>`coalesce(sum(case when ${usageEvents.origin} = 'cache_stale' then 1 else 0 end), 0)`,
      bytes: sql<number>`coalesce(sum(case when ${usageEvents.completedDownload} and ${usageEvents.origin} = 'upstream_live' then ${usageEvents.bytesSent} else 0 end), 0)`,
      averageDurationMs: sql<number>`coalesce(avg(case when ${usageEvents.upstreamOutcome} is not null then coalesce(${usageEvents.upstreamDurationMs}, ${usageEvents.durationMs}) end), 0)`,
    }).from(usageEvents).where(and(...analyticsWhere(filters))).groupBy(usageEvents.upstreamId, usageEvents.registry).all().filter((row) => row.upstreamId !== null);
  }

  clients(filters: AnalyticsFilters): unknown[] {
    return this.db.select({
      clientFamily: usageEvents.clientFamily, requests: sql<number>`count(*)`,
      downloads: sql<number>`coalesce(sum(case when ${usageEvents.completedDownload} then 1 else 0 end), 0)`,
      bytes: sql<number>`coalesce(sum(case when ${usageEvents.completedDownload} then ${usageEvents.bytesSent} else 0 end), 0)`,
    }).from(usageEvents).where(and(...analyticsWhere(filters))).groupBy(usageEvents.clientFamily).orderBy(desc(sql`count(*)`)).all().map((row) => ({ ...row, clientFamily: row.clientFamily ?? "unknown" }));
  }

  packageExists(packageId: number): boolean {
    return this.db.select({ id: packages.id }).from(packages).where(eq(packages.id, packageId)).get() !== undefined;
  }

  latestUpstreamHealth(): Array<{ upstreamId: string; lastSuccessAt: string | null; lastFailureAt: string | null }> {
    const rows = this.db.select({
      upstreamId: usageEvents.upstreamId,
      lastSuccessAt: sql<number>`max(case when ${usageEvents.upstreamOutcome} = 'success' then ${usageEvents.timestamp} end)`,
      lastFailureAt: sql<number>`max(case when ${usageEvents.upstreamOutcome} in ('error', 'timeout') then ${usageEvents.timestamp} end)`,
    }).from(usageEvents).where(gt(usageEvents.upstreamId, "")).groupBy(usageEvents.upstreamId).all();
    return rows.map((row) => ({ upstreamId: row.upstreamId!, lastSuccessAt: row.lastSuccessAt ? new Date(row.lastSuccessAt).toISOString() : null, lastFailureAt: row.lastFailureAt ? new Date(row.lastFailureAt).toISOString() : null }));
  }
}
