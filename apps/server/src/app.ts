import { messageOf, statusOf } from "@repo-services/core";
import { sql } from "drizzle-orm";
import { usageEvents } from "@repo-services/db";
import express, { type NextFunction, type Request, type Response } from "express";

import { createAuthMiddleware, type RegistryContext } from "./auth";
import { createManagementRouter, managementAccess, storageSummary } from "./management";
import { Observability } from "./observability";
import { createContainerRouter } from "./registries/container";
import { createApiRouter } from "./routes";

export function createApp(context: RegistryContext) {
  const app = express();
  const observability = context.observability ?? new Observability(context.db);
  const ctx: RegistryContext = { ...context, observability };

  app.disable("x-powered-by");
  app.set("trust proxy", true);
  app.use(observability.middleware());

  app.get("/healthz", (_req, res) => res.type("application/json").send(JSON.stringify({ status: "ok" })));
  app.get("/readyz", async (_req, res, next) => {
    try {
      const checks: Record<string, { status: "ok" | "error"; detail?: string }> = { database: { status: "ok" }, migrations: { status: "ok" }, storage: { status: "ok" } };
      try { ctx.db.select({ ok: sql<number>`1` }).from(sql`(select 1) as readiness`).get(); } catch { checks.database = { status: "error", detail: "database query failed" }; }
      try {
        const migrated = ctx.db.select({ id: usageEvents.id }).from(usageEvents).limit(1).all();
        void migrated;
      } catch { checks.migrations = { status: "error", detail: "control-plane migration is missing" }; }
      try { await ctx.content.has("0".repeat(64)); } catch { checks.storage = { status: "error", detail: "content store is unavailable" }; }
      const status = Object.values(checks).every((check) => check.status === "ok") ? "ok" : "error";
      res.status(status === "ok" ? 200 : 503).json({ status, checks });
    } catch (error) { next(error); }
  });
  app.get("/metrics", managementAccess(ctx), async (_req, res, next) => {
    try {
      const storage = await storageSummary(ctx) as Record<string, unknown>;
      observability.set("repo_services_storage_packages", {}, Number(storage.packages));
      observability.set("repo_services_storage_versions", {}, Number(storage.versions));
      observability.set("repo_services_storage_blobs", {}, Number(storage.blobs));
      observability.set("repo_services_storage_logical_bytes", {}, Number(storage.logicalBytes));
      observability.set("repo_services_storage_physical_bytes", {}, Number(storage.physicalBytes));
      observability.set("repo_services_storage_deduplicated_bytes", {}, Number(storage.deduplicatedBytes));
      if (storage.filesystemFreeBytes !== undefined) observability.set("repo_services_storage_free_bytes", {}, Number(storage.filesystemFreeBytes));
      for (const row of storage.byRegistry as Array<{ registry: string; packages: number; versions: number; logicalBytes: number }>) {
        observability.set("repo_services_storage_packages", { registry: row.registry }, row.packages);
        observability.set("repo_services_storage_versions", { registry: row.registry }, row.versions);
        observability.set("repo_services_storage_logical_bytes", { registry: row.registry }, row.logicalBytes);
      }
      const cache = ctx.proxy.summary() as unknown as { entries: number; bytes: number; byKind: Array<{ registry: string; kind: string; entries: number; bytes: number }> };
      for (const row of cache.byKind) {
        observability.set("repo_services_proxy_cache_entries", { registry: row.registry, kind: row.kind }, row.entries);
        observability.set("repo_services_proxy_cache_bytes", { registry: row.registry, kind: row.kind }, row.bytes);
      }
      res.type("text/plain; version=0.0.4; charset=utf-8").send(observability.render());
    } catch (error) { next(error); }
  });
  app.use("/api/manage/v1", express.json({ limit: "32kb" }), createManagementRouter(ctx));

  app.use(createAuthMiddleware(ctx.config));
  app.use("/v2", createContainerRouter(ctx));
  app.use("/api/packages", createApiRouter(ctx));

  app.use((_req, res) => res.status(404).type("application/json").send(JSON.stringify({ error: "not found" })));
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) { res.destroy(); return; }
    const status = statusOf(error);
    if (status >= 500) console.error(JSON.stringify({ level: "error", message: "registry request failed" }));
    res.status(status).type("application/json").send(JSON.stringify({ error: messageOf(error) }));
  });
  return app;
}
