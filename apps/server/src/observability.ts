import { randomUUID } from "node:crypto";

import { AnalyticsStore, packages, type NewUsageEvent } from "@repo-services/db";
import { and, eq } from "drizzle-orm";
import type { NextFunction, Request, RequestHandler, Response } from "express";

export const REGISTRIES = ["npm", "cargo", "helm", "generic", "go", "rubygems", "swift", "oci"] as const;
export type RegistryType = (typeof REGISTRIES)[number];
export type EventType = "metadata.fetch" | "artifact.download" | "package.publish" | "package.delete" | "version.yank" | "version.unyank" | "tag.update" | "blob.upload" | "manifest.fetch" | "auth.verify";
export type EventOrigin = "local" | "cache_fresh" | "cache_stale" | "upstream_live" | "unknown";

export interface ProxyRequestState {
  registry: RegistryType;
  upstreamId: string;
  kind: "metadata" | "artifact";
  cacheResult?: "fresh" | "stale" | "miss";
  upstreamOutcome?: "success" | "error" | "timeout";
  upstreamDurationMs?: number;
  origin?: EventOrigin;
}

const routeLabels: Array<[RegExp, string]> = [
  [/^\/healthz$/, "/healthz"], [/^\/readyz$/, "/readyz"], [/^\/metrics$/, "/metrics"],
  [/^\/api\/manage\/v1\//, "/api/manage/v1"], [/^\/v2\//, "/v2"],
  [/^\/api\/packages\/[^/]+\/npm\//, "/api/packages/:owner/npm"],
  [/^\/api\/packages\/[^/]+\/cargo\//, "/api/packages/:owner/cargo"],
  [/^\/api\/packages\/[^/]+\/helm\//, "/api/packages/:owner/helm"],
  [/^\/api\/packages\/[^/]+\/generic\//, "/api/packages/:owner/generic"],
  [/^\/api\/packages\/[^/]+\/go\//, "/api/packages/:owner/go"],
  [/^\/api\/packages\/[^/]+\/rubygems\//, "/api/packages/:owner/rubygems"],
  [/^\/api\/packages\/[^/]+\/swift\//, "/api/packages/:owner/swift"],
];

function bounded(value: string, allowed: readonly string[], fallback = "unknown"): string {
  return allowed.includes(value) ? value : fallback;
}

export function registryForPath(path: string): RegistryType | null {
  if (path.startsWith("/v2")) return "oci";
  const match = /^\/api\/packages\/[^/]+\/([^/]+)/.exec(path);
  if (!match) return null;
  const value = match[1] === "container" ? "oci" : match[1]!;
  return (REGISTRIES as readonly string[]).includes(value) ? value as RegistryType : null;
}

export function cacheIdentity(key: string, kind: "metadata" | "artifact" = "metadata"): ProxyRequestState {
  const parts = key.split(":");
  const candidate = parts[0] === "container" ? "oci" : parts[0];
  const registry = bounded(candidate ?? "", REGISTRIES) as RegistryType;
  const aliases: Record<string, string> = { container: "oci", goproxy: "go" };
  return { registry, upstreamId: aliases[registry] ?? registry, kind };
}

export function classifyOperation(method: string, path: string, registry: RegistryType | null): EventType | null {
  if (!registry) return null;
  const upper = method.toUpperCase();
  if (["POST", "PUT", "PATCH", "DELETE"].includes(upper)) {
    if (path.includes("/yank")) return upper === "DELETE" ? "version.yank" : "version.unyank";
    if (path.includes("dist-tags") || path.includes("/tags/")) return "tag.update";
    if (registry === "oci" && (path.includes("/blobs/uploads") || (upper === "PUT" && path.includes("/manifests/")))) return "blob.upload";
    if (upper === "DELETE") return "package.delete";
    return "package.publish";
  }
  if (upper !== "GET" && upper !== "HEAD") return "metadata.fetch";
  if (registry === "oci" && path.includes("/manifests/")) return "manifest.fetch";
  if (registry === "oci" && path.includes("/blobs/")) return "artifact.download";
  if (registry === "generic") return "artifact.download";
  if (registry === "npm" && path.includes("/-/")) return "artifact.download";
  if (registry === "cargo" && (path.endsWith("/download") || path.endsWith(".crate"))) return "artifact.download";
  if (registry === "helm" && (path.endsWith(".tgz") || path.endsWith(".prov"))) return "artifact.download";
  if (registry === "go" && path.endsWith(".zip")) return "artifact.download";
  if (registry === "rubygems" && path.endsWith(".gem")) return "artifact.download";
  if (registry === "swift" && path.endsWith(".zip")) return "artifact.download";
  return "metadata.fetch";
}

function safeDecode(value: string): string {
  try { return decodeURIComponent(value); } catch { return value.slice(0, 256); }
}

function packageNameForPath(path: string, registry: RegistryType): string | null {
  const prefix = `/api/packages/`;
  if (registry === "oci") {
    const match = /^\/v2\/(.+)\/(?:manifests|blobs|tags|referrers)/.exec(path);
    return match?.[1] ?? null;
  }
  if (!path.startsWith(prefix)) return null;
  const rest = path.slice(prefix.length).split("/");
  const registryIndex = rest.findIndex((part) => part === registry || (registry === "go" && part === "goproxy"));
  if (registryIndex < 0) return null;
  const parts = rest.slice(registryIndex + 1).filter(Boolean);
  if (registry === "npm") {
    if (parts[0]?.startsWith("-")) return null;
    if (parts[0]?.startsWith("@")) return parts.length > 1 ? `${safeDecode(parts[0])}/${safeDecode(parts[1]!)}` : safeDecode(parts[0]);
    return parts[0] ? safeDecode(parts[0]) : null;
  }
  if (registry === "go") return parts.slice(0, -2).join("/") || null;
  if (registry === "cargo") {
    const cratesIndex = parts.indexOf("crates");
    return cratesIndex >= 0 ? parts[cratesIndex + 1] ?? null : parts.at(-1) ?? null;
  }
  if (registry === "helm") {
    const filename = parts.at(-1) ?? "";
    const match = /^(.+)-(v?\d+\.\d+\.\d+[^/]*)\.tgz(?:\.prov)?$/.exec(filename);
    return match?.[1] ?? null;
  }
  if (registry === "rubygems") {
    if (parts[0] === "gems") return parts[1]?.replace(/\.gem$/, "") ?? null;
    if (parts[0] === "info") return parts[1] ?? null;
    return null;
  }
  if (registry === "swift") return parts.length >= 2 ? `${parts[0]}.${parts[1]}` : null;
  return parts[0] ?? null;
}

export function clientFor(userAgent: string | undefined): { family: string; version: string | null } {
  const ua = userAgent ?? "";
  const match = /^(npm|pnpm|yarn|bun|cargo|helm|go|RubyGems|Bundler|SwiftPM|docker|containerd|oras)\/?\s*([v0-9][^\s;)]*)?/i.exec(ua);
  if (!match) return { family: "unknown", version: null };
  const family = match[1]!.toLowerCase() === "go" ? "go" : match[1]!.toLowerCase();
  return { family, version: match[2]?.slice(0, 64) ?? null };
}

function routeFor(path: string): string {
  return routeLabels.find(([pattern]) => pattern.test(path))?.[1] ?? "unmatched";
}

function metricKey(labels: Record<string, string | number>): string {
  return Object.keys(labels).sort().map((key) => `${key}=${String(labels[key])}`).join("\u0001");
}

function labelsFor(key: string): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const item of key.split("\u0001")) {
    const index = item.indexOf("=");
    labels[item.slice(0, index)] = item.slice(index + 1).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
  }
  return labels;
}

export class Observability {
  readonly analytics: AnalyticsStore;
  private readonly counters = new Map<string, number>();
  private droppedEvents = 0;

  constructor(readonly db: ConstructorParameters<typeof AnalyticsStore>[0]) {
    this.analytics = new AnalyticsStore(db);
    this.set("repo_services_build_info", { version: process.env.npm_package_version || "0.1.0", commit: process.env.SOURCE_COMMIT || process.env.GIT_COMMIT || "unknown" }, 1);
  }

  set(name: string, labels: Record<string, string | number> = {}, value = 0): void {
    this.counters.set(`${name}\u0002${metricKey(labels)}`, value);
  }

  increment(name: string, labels: Record<string, string | number> = {}, value = 1): void {
    const key = `${name}\u0002${metricKey(labels)}`;
    this.counters.set(key, (this.counters.get(key) ?? 0) + value);
  }

  cacheLookup(state: ProxyRequestState, result: "fresh" | "stale" | "miss"): void {
    state.cacheResult = result;
    this.increment("repo_services_proxy_cache_lookups_total", { registry: state.registry, kind: state.kind, result });
  }

  upstream(state: ProxyRequestState, result: "success" | "error" | "timeout", durationMs: number): void {
    state.upstreamOutcome = result;
    state.upstreamDurationMs = Math.max(0, Math.round(durationMs));
    this.increment("repo_services_proxy_upstream_requests_total", { registry: state.registry, upstream: state.upstreamId, result });
    this.increment("repo_services_proxy_upstream_duration_seconds_sum", { registry: state.registry, upstream: state.upstreamId }, durationMs / 1000);
    this.increment("repo_services_proxy_upstream_duration_seconds_count", { registry: state.registry, upstream: state.upstreamId });
    if (result === "timeout") this.increment("repo_services_proxy_upstream_timeouts_total", { registry: state.registry, upstream: state.upstreamId });
  }

  stale(state: ProxyRequestState): void {
    state.origin = "cache_stale";
    this.increment("repo_services_proxy_stale_responses_total", { registry: state.registry, upstream: state.upstreamId });
  }

  recordAudit(event: Parameters<AnalyticsStore["recordAudit"]>[0]): void {
    try { this.analytics.recordAudit(event); } catch { this.droppedEvents++; }
  }

  recordError(event: Parameters<AnalyticsStore["recordError"]>[0]): void {
    try { this.analytics.recordError(event); } catch { this.droppedEvents++; }
  }

  middleware(): RequestHandler {
    return (req: Request, res: Response, next: NextFunction) => {
      const started = process.hrtime.bigint();
      const initialRegistry = registryForPath(req.path) ?? "management";
      this.increment("repo_services_http_requests_in_flight", { registry: initialRegistry });
      const requestId = req.get("x-request-id")?.slice(0, 128) || randomUUID();
      res.setHeader("x-request-id", requestId);
      res.locals.requestId = requestId;
      const state: ProxyRequestState = { registry: registryForPath(req.path) ?? "unknown" as RegistryType, upstreamId: "unknown", kind: "metadata" };
      res.locals.proxy = state;
      let bytesSent = 0;
      let logged = false;
      const originalWrite = res.write.bind(res);
      const originalEnd = res.end.bind(res);
      res.write = ((chunk: unknown, ...args: unknown[]) => {
        if (chunk != null) bytesSent += Buffer.byteLength(chunk as string | Uint8Array);
        return originalWrite(chunk as never, ...args as []);
      }) as typeof res.write;
      res.end = ((chunk?: unknown, ...args: unknown[]) => {
        if (chunk != null && typeof chunk !== "function") bytesSent += Buffer.byteLength(chunk as string | Uint8Array);
        return originalEnd(chunk as never, ...args as []);
      }) as typeof res.end;

      const complete = (aborted: boolean) => {
        if (logged) return;
        logged = true;
        this.increment("repo_services_http_requests_in_flight", { registry: initialRegistry }, -1);
        const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
        const path = req.originalUrl.split("?", 1)[0]!;
        const registry = registryForPath(path);
        const operation = classifyOperation(req.method, path, registry);
        const route = routeFor(path);
        const status = res.statusCode;
        const statusClass = `${Math.floor(status / 100)}xx`;
        const result = aborted ? "aborted" : status === 401 || status === 403 ? "rejected" : status >= 400 ? "error" : "success";
        const origin: EventOrigin = (res.locals.origin as EventOrigin | undefined) ?? (registry ? "local" : "unknown");
        const proxy = res.locals.proxy as ProxyRequestState;
        const responseBytes = Number(res.getHeader("content-length") ?? 0) || 0;
        this.increment("repo_services_http_requests_total", { registry: registry ?? "management", method: req.method, route, status_class: statusClass });
        this.increment("repo_services_http_request_duration_seconds_sum", { registry: registry ?? "management", method: req.method, route }, durationMs / 1000);
        this.increment("repo_services_http_request_duration_seconds_count", { registry: registry ?? "management", method: req.method, route });
        if (operation) this.increment("repo_services_registry_operations_total", { registry: registry!, operation, result });
        if (aborted && operation) this.increment("repo_services_registry_aborted_responses_total", { registry: registry!, operation });
        if (operation) this.increment("repo_services_http_response_bytes_total", { registry: registry!, operation, origin }, bytesSent);
        if (status === 401 || status === 403) this.increment("repo_services_auth_failures_total", { registry: registry ?? "management", reason: status === 401 ? "authentication" : "authorization" });
        console.log(JSON.stringify({ timestamp: new Date().toISOString(), level: status >= 500 ? "error" : "info", requestId, method: req.method, route, registry: registry ?? "management", status, durationMs: Math.round(durationMs), bytesSent, result }));
        if (operation && registry) {
          const client = clientFor(req.get("user-agent"));
          const packageName = packageNameForPath(path, registry);
          let packageId: number | null = null;
          if (packageName) {
            try {
              packageId = this.db.select({ id: packages.id }).from(packages).where(and(
                eq(packages.lowerName, packageName.toLowerCase()),
                eq(packages.type, registry === "oci" ? "container" : registry),
              )).get()?.id ?? null;
            } catch { /* analytics lookup must never affect the response */ }
          }
          const completedDownload = !aborted && req.method === "GET" && operation === "artifact.download" && status >= 200 && status < 300 && status !== 304 && result === "success";
          const event: NewUsageEvent = {
            timestamp: new Date(), requestId, eventType: operation, registry, packageName,
            origin, status, responseBytes, bytesSent, durationMs: Math.round(durationMs),
            clientFamily: client.family, clientVersion: client.version, upstreamId: proxy.upstreamId === "unknown" ? null : proxy.upstreamId,
            result, completedDownload, cacheResult: proxy.cacheResult, upstreamOutcome: proxy.upstreamOutcome, upstreamDurationMs: proxy.upstreamDurationMs,
          };
          try { this.analytics.recordUsage(event); } catch { this.droppedEvents++; }
          if (["package.publish", "package.delete", "version.yank", "version.unyank", "tag.update", "blob.upload"].includes(operation)) {
            this.recordAudit({ timestamp: new Date(), requestId, action: operation, registry, result, authenticated: req.auth?.authenticated ?? false, detail: packageName });
          }
          if (status >= 500) this.recordError({ timestamp: new Date(), requestId, registry, operation, upstreamId: event.upstreamId, status, errorCode: proxy.upstreamOutcome, message: `request failed with status ${status}` });
        }
      };
      res.once("finish", () => complete(false));
      res.once("close", () => complete(!res.writableEnded));
      res.socket?.once("close", () => complete(!res.writableEnded));
      next();
    };
  }

  render(): string {
    this.counters.set(`repo_services_analytics_events_dropped_total\u0002reason=storage`, this.droppedEvents);
    const lines: string[] = [];
    const seen = new Set<string>();
    for (const [compound, value] of [...this.counters.entries()].sort()) {
      const [name, key] = compound.split("\u0002");
      if (!name) continue;
      if (!seen.has(name)) {
        seen.add(name);
        const gauge = name === "repo_services_build_info" || name.endsWith("_in_flight") || name.startsWith("repo_services_storage_") || name === "repo_services_proxy_cache_entries" || name === "repo_services_proxy_cache_bytes" ? "gauge" : "counter";
        lines.push(`# TYPE ${name} ${gauge}`);
      }
      const labels = labelsFor(key ?? "");
      const rendered = Object.entries(labels).map(([label, labelValue]) => `${label}="${labelValue}"`).join(",");
      lines.push(`${name}${rendered ? `{${rendered}}` : ""} ${value}`);
    }
    return `${lines.join("\n")}\n`;
  }
}

export function proxyState(res: Response, key: string, kind: "metadata" | "artifact"): ProxyRequestState {
  const existing = res.locals.proxy as ProxyRequestState | undefined;
  const identity = cacheIdentity(key, kind);
  const state = { ...existing, ...identity };
  res.locals.proxy = state;
  return state;
}
