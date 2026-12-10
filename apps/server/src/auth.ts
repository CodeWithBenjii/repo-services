import type { AppConfig } from "@repo-services/core";
import { safeEqual } from "@repo-services/core";
import type { Db, PackageStore } from "@repo-services/db";
import type { ProxyCache } from "@repo-services/proxy";
import { parseCredentials } from "@repo-services/http";
import type { ContentStore } from "@repo-services/storage";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { Observability } from "./observability";

export interface RegistryContext {
  config: AppConfig;
  db: Db;
  store: PackageStore;
  content: ContentStore;
  proxy: ProxyCache;
  observability?: Observability;
}

function unauthorized(res: Response, realm = "Repo Services"): void {
  res.setHeader("WWW-Authenticate", `Basic realm="${realm}"`);
  res.status(401).json({ error: "authentication required" });
}

export function createAuthMiddleware(config: AppConfig): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    const credentials = parseCredentials(req);
    const authenticated = credentials !== null && ((credentials.password !== undefined && safeEqual(credentials.password, config.apiKey)) || (credentials.username !== undefined && safeEqual(credentials.username, config.apiKey)));
    req.auth = { authenticated, user: config.owner };
    next();
  };
}

export function readAccess(config: AppConfig): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    if (config.requireAuthForRead && !req.auth.authenticated) { unauthorized(res); return; }
    next();
  };
}

export function writeAccess(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.auth.authenticated) { unauthorized(res); return; }
    next();
  };
}

export function ownerGuard(config: AppConfig): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const owner = typeof req.params.owner === "string" ? req.params.owner : "";
    if (owner.toLowerCase() !== config.ownerLower) { res.status(404).json({ error: "owner not found" }); return; }
    next();
  };
}
