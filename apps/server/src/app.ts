import { messageOf, statusOf } from "@repo-services/core";
import express, { type NextFunction, type Request, type Response } from "express";

import { createAuthMiddleware, type RegistryContext } from "./auth";
import { createContainerRouter } from "./registries/container";
import { createApiRouter } from "./routes";

export function createApp(ctx: RegistryContext) {
  const app = express();

  app.disable("x-powered-by");
  app.set("trust proxy", true);

  app.use(createAuthMiddleware(ctx.config));

  app.get("/healthz", (_req, res) => {
    res.type("application/json").send(JSON.stringify({ status: "ok" }));
  });

  app.use("/v2", createContainerRouter(ctx));
  app.use("/api/packages", createApiRouter(ctx));

  app.use((_req, res) => {
    res.status(404).type("application/json").send(JSON.stringify({ error: "not found" }));
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }

    const status = statusOf(error);
    if (status >= 500) console.error(error);
    res
      .status(status)
      .type("application/json")
      .send(JSON.stringify({ error: messageOf(error) }));
  });

  return app;
}
