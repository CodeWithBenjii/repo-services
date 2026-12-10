import { Router } from "express";

import { ownerGuard, type RegistryContext } from "./auth";
import { createCargoRouter } from "./registries/cargo";
import { createContainerRouter } from "./registries/container";
import { createGenericRouter } from "./registries/generic";
import { createGoProxyRouter } from "./registries/goproxy";
import { createHelmRouter } from "./registries/helm";
import { createNpmRouter } from "./registries/npm";
import { createRubyGemsRouter } from "./registries/rubygems";
import { createSwiftRouter } from "./registries/swift";

export function createApiRouter(ctx: RegistryContext): Router {
  const router = Router();

  router.use("/:owner", ownerGuard(ctx.config));

  router.use("/:owner/generic", createGenericRouter(ctx));
  router.use("/:owner/npm", createNpmRouter(ctx));
  router.use("/:owner/helm", createHelmRouter(ctx));
  router.use("/:owner/cargo", createCargoRouter(ctx));
  router.use("/:owner/go", createGoProxyRouter(ctx));
  router.use("/:owner/rubygems", createRubyGemsRouter(ctx));
  router.use("/:owner/swift", createSwiftRouter(ctx));

  return router;
}

export { createContainerRouter };
