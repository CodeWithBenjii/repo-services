import { readFile } from "node:fs/promises";

import { badRequest, collectToHashedFile, notFound, readZip } from "@repo-services/core";
import { asyncHandler, sendJson, sendText } from "@repo-services/http";
import { Router, type Response } from "express";

import { readAccess, writeAccess, type RegistryContext } from "../auth";
import { serveBlob } from "../registry-helpers";
import { sendProxyBuffer, sendProxyFile } from "../upstream";

const GO_MOD_PROPERTY = "go.mod";
const GO_VERSION_PATTERN = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const MAX_GO_MOD_SIZE = 16 * 1024 * 1024;

function goUpstream(ctx: RegistryContext) {
  return ctx.config.proxy.enabled ? ctx.config.proxy.goproxy : undefined;
}

function error(res: Response, status: number, message: string): void {
  sendText(res, status, message);
}

interface GoPackage {
  name: string;
  version: string;
  goMod: string;
}

function parsePackage(data: Buffer): GoPackage {
  let entries;
  try {
    entries = readZip(data, { maxTotalBytes: 512 * 1024 * 1024 });
  } catch {
    throw badRequest("package has invalid structure");
  }

  let name = "";
  let version = "";
  let goMod: string | null = null;

  for (const entry of entries) {
    const slash = entry.name.lastIndexOf("/");
    if (slash === -1) continue;

    const directory = entry.name.slice(0, slash);
    const at = directory.indexOf("@");
    if (at === -1) continue;

    const moduleName = directory.slice(0, at);
    const remainder = directory.slice(at + 1);

    if (!name) {
      name = moduleName;
      version = remainder.split("/")[0];
      if (!GO_VERSION_PATTERN.test(version)) throw badRequest("package version is invalid");
    }

    if (remainder.includes("/")) continue;

    if (entry.name.slice(slash + 1) === "go.mod") {
      if (entry.size > MAX_GO_MOD_SIZE) throw badRequest("go.mod file is too large");
      goMod = entry.content.toString("utf8");
      return { name, version, goMod };
    }
  }

  if (!name) throw badRequest("package has invalid structure");
  return { name, version, goMod: `module ${name}` };
}

export function createGoProxyRouter(ctx: RegistryContext): Router {
  const router = Router();
  const read = readAccess(ctx.config);
  const write = writeAccess();

  router.put(
    "/upload",
    write,
    asyncHandler(async (req, res) => {
      const hashed = await collectToHashedFile(req, ctx.config.tempDir, {
        maxBytes: ctx.config.maxUploadBytes,
      });

      let parsed: GoPackage;
      try {
        parsed = parsePackage(await readFile(hashed.path));
      } catch (err) {
        await hashed.dispose();
        throw err;
      }

      try {
        await ctx.store.createVersion({
          owner: ctx.config.owner,
          type: "go",
          name: parsed.name,
          version: parsed.version,
          file: { name: `${parsed.version}.zip`, hashed, isLead: true },
          versionProperties: { [GO_MOD_PROPERTY]: parsed.goMod },
        });
      } catch (err) {
        await hashed.dispose();
        throw err;
      }

      res.status(201).end();
    }),
  );

  router.get("/sumdb/sum.golang.org/supported", read, (_req, res) => {
    res.status(404).end();
  });

  router.use(
    read,
    asyncHandler(async (req, res) => {
      if (!["GET", "HEAD"].includes(req.method.toUpperCase())) {
        error(res, 405, "method not allowed");
        return;
      }

      const raw = new URL(req.url, "http://localhost").pathname;
      const path = raw
        .split("/")
        .filter((segment) => segment !== "")
        .map((segment) => decodeURIComponent(segment))
        .join("/");

      const upstream = goUpstream(ctx);
      const upstreamUrl = upstream ? `${upstream.url}${raw}` : "";

      if (path.endsWith("/@v/list")) {
        const name = path.slice(0, -"/@v/list".length);
        const versions = ctx.store.getVersionsByName(ctx.config.owner, "go", name);
        if (versions.length === 0) {
          if (upstream) {
            await sendProxyBuffer(ctx, res, upstreamUrl, {
              cacheKey: `go:${upstreamUrl}`,
              contentType: "text/plain; charset=utf-8",
            });
            return;
          }
          return error(res, 404, "package not found");
        }

        const sorted = [...versions].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
        sendText(res, 200, `${sorted.map((version) => version.version).join("\n")}\n`);
        return;
      }

      if (path.endsWith("/@latest")) {
        const name = path.slice(0, -"/@latest".length);
        try {
          const version = resolveVersion(ctx, name, "latest");
          sendJson(res, 200, {
            Version: version.version,
            Time: version.createdAt.toISOString(),
          });
          return;
        } catch (err) {
          if (!upstream) throw err;
          await sendProxyBuffer(ctx, res, upstreamUrl, { cacheKey: `go:${upstreamUrl}` });
          return;
        }
      }

      const match = path.match(/^(.*)\/@v\/(.+)\.(zip|info|mod)$/);
      if (!match) {
        error(res, 404, "not found");
        return;
      }

      const [, name, requested, extension] = match;

      let version;
      try {
        version = resolveVersion(ctx, name, requested);
      } catch (err) {
        if (!upstream) throw err;
        if (extension === "zip") {
          await sendProxyFile(ctx, res, upstreamUrl, {
            cacheKey: `go:${upstreamUrl}`,
            contentType: "application/zip",
            filename: `${requested}.zip`,
          });
        } else {
          await sendProxyBuffer(ctx, res, upstreamUrl, { cacheKey: `go:${upstreamUrl}` });
        }
        return;
      }

      if (extension === "info") {
        sendJson(res, 200, {
          Version: version.version,
          Time: version.createdAt.toISOString(),
        });
        return;
      }

      if (extension === "mod") {
        const goMod = ctx.store.getProperty("version", version.id, GO_MOD_PROPERTY);
        if (goMod === undefined) return error(res, 404, "go.mod not found");
        sendText(res, 200, goMod);
        return;
      }

      const files = ctx.store.getFiles(version.id);
      if (files.length !== 1) return error(res, 404, "package file not found");
      await serveBlob(res, ctx, files[0].blob, {
        contentType: "application/zip",
        filename: files[0].file.name,
        lastModified: files[0].file.createdAt,
      });
    }),
  );

  return router;
}

function resolveVersion(ctx: RegistryContext, name: string, requested: string) {
  if (requested === "latest") {
    const versions = ctx.store.getVersionsByName(ctx.config.owner, "go", name);
    const latest = [...versions].sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
    ).at(-1);
    if (!latest) throw notFound("package not found");
    return latest;
  }

  const version = ctx.store.getVersionByName(ctx.config.owner, "go", name, requested);
  if (!version) throw notFound("package not found");
  return version;
}
