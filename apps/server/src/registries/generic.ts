import {
  collectToHashedFile,
  DuplicateError,
  notFound,
} from "@repo-services/core";
import { asyncHandler } from "@repo-services/http";
import { Router, type Response } from "express";

import { readAccess, writeAccess, type RegistryContext } from "../auth";
import { param, serveBlob } from "../registry-helpers";

const PACKAGE_NAME_PATTERN = /^[-_+.\w]+$/;
const FILENAME_PATTERN = /^[-_+=:;.()[\]{}~!@#$%^& \w]+$/;

function isValidPackageName(name: string): boolean {
  if (name.length === 1 && !/[a-zA-Z0-9]/.test(name)) return false;
  return PACKAGE_NAME_PATTERN.test(name) && name !== "..";
}

function isValidFileName(name: string): boolean {
  return FILENAME_PATTERN.test(name) && name.trim() === name && name !== "." && name !== "..";
}

function error(res: Response, status: number, message: string): void {
  res.status(status).type("text/plain; charset=utf-8").send(message);
}

export function createGenericRouter(ctx: RegistryContext): Router {
  const router = Router();
  const read = readAccess(ctx.config);
  const write = writeAccess();

  router.get(
    "/:packagename/:packageversion/:filename",
    read,
    asyncHandler(async (req, res) => {
      const version = ctx.store.getVersionByName(
        ctx.config.owner,
        "generic",
        param(req, "packagename"),
        param(req, "packageversion"),
      );
      if (!version) throw notFound("package not found");

      const file = ctx.store.getFile(version.id, param(req, "filename"));
      if (!file) throw notFound("package file not found");

      await serveBlob(res, ctx, file.blob, {
        filename: file.file.name,
        lastModified: file.file.createdAt,
      });
    }),
  );

  router.head(
    "/:packagename/:packageversion/:filename",
    read,
    asyncHandler(async (req, res) => {
      const version = ctx.store.getVersionByName(
        ctx.config.owner,
        "generic",
        param(req, "packagename"),
        param(req, "packageversion"),
      );
      if (!version) throw notFound("package not found");

      const file = ctx.store.getFile(version.id, param(req, "filename"));
      if (!file) throw notFound("package file not found");

      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Length", String(file.blob.size));
      res.status(200).end();
    }),
  );

  router.put(
    "/:packagename/:packageversion/:filename",
    write,
    asyncHandler(async (req, res) => {
      const packageName = param(req, "packagename");
      const filename = param(req, "filename");
      const packageVersion = param(req, "packageversion");

      if (!isValidPackageName(packageName)) return error(res, 400, "invalid package name");
      if (!isValidFileName(filename)) return error(res, 400, "invalid filename");
      if (packageVersion !== packageVersion.trim()) return error(res, 400, "invalid package version");

      const hashed = await collectToHashedFile(req, ctx.config.tempDir, {
        maxBytes: ctx.config.maxUploadBytes,
      });

      try {
        await ctx.store.createOrAddFile({
          owner: ctx.config.owner,
          type: "generic",
          name: packageName,
          version: packageVersion,
          file: { name: filename, hashed, isLead: true },
        });
      } catch (err) {
        if (err instanceof DuplicateError) return error(res, 409, err.message);
        throw err;
      }

      res.status(201).end();
    }),
  );

  router.delete(
    "/:packagename/:packageversion",
    write,
    asyncHandler(async (req, res) => {
      const version = ctx.store.getVersionByName(
        ctx.config.owner,
        "generic",
        param(req, "packagename"),
        param(req, "packageversion"),
      );
      if (!version) return error(res, 404, "package not found");

      ctx.store.deleteVersion(version.id);
      res.status(204).end();
    }),
  );

  router.delete(
    "/:packagename/:packageversion/:filename",
    write,
    asyncHandler(async (req, res) => {
      const version = ctx.store.getVersionByName(
        ctx.config.owner,
        "generic",
        param(req, "packagename"),
        param(req, "packageversion"),
      );
      if (!version) return error(res, 404, "package not found");

      const file = ctx.store.getFile(version.id, param(req, "filename"));
      if (!file) return error(res, 404, "package file not found");

      const files = ctx.store.getFiles(version.id);
      if (files.length === 1) {
        ctx.store.deleteVersion(version.id);
      } else {
        ctx.store.deleteFile(file.file.id);
      }

      res.status(204).end();
    }),
  );

  return router;
}
