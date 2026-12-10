import { readFile } from "node:fs/promises";

import {
  badRequest,
  collectToHashedFile,
  notFound,
  readTarGz,
  requireSemver,
} from "@repo-services/core";
import { asyncHandler, guessBaseUrl } from "@repo-services/http";
import { Router } from "express";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import { readAccess, writeAccess, type RegistryContext } from "../auth";
import { param, parseMetadata, serveBlob } from "../registry-helpers";

export interface ChartMetadata {
  apiVersion: string;
  type?: string;
  name: string;
  version: string;
  appVersion?: string;
  home?: string;
  sources?: string[];
  description?: string;
  keywords?: string[];
  maintainers?: { name?: string; email?: string; url?: string }[];
  icon?: string;
  condition?: string;
  tags?: string;
  deprecated?: boolean;
  annotations?: Record<string, string>;
  kubeVersion?: string;
  dependencies?: unknown[];
}

function parseChartFile(content: string): ChartMetadata {
  let metadata: ChartMetadata;
  try {
    metadata = parseYaml(content) as ChartMetadata;
  } catch {
    throw badRequest("chart is invalid");
  }

  if (!metadata || typeof metadata !== "object") throw badRequest("chart is invalid");
  if (!metadata.apiVersion) throw badRequest("chart is invalid");
  if (metadata.type && metadata.type !== "application" && metadata.type !== "library") {
    throw badRequest("chart is invalid");
  }
  if (!metadata.name) throw badRequest("package name is invalid");
  requireSemver(metadata.version, "package version");
  return metadata;
}

function parseProvenance(content: string): ChartMetadata {
  const match = content.match(
    /-----BEGIN PGP SIGNED MESSAGE-----\r?\n([\s\S]*?)-----BEGIN PGP SIGNATURE-----/,
  );
  if (!match) throw badRequest("provenance file is invalid");

  const body = match[1].replace(/\r\n/g, "\n");
  const separator = body.indexOf("\n\n");
  const plaintext = separator >= 0 ? body.slice(separator + 2) : body;
  return parseChartFile(plaintext);
}

function chartFilename(metadata: ChartMetadata): string {
  return `${metadata.name}-${metadata.version}.tgz`.toLowerCase();
}

function provenanceFilename(metadata: ChartMetadata): string {
  return `${metadata.name}-${metadata.version}.tgz.prov`.toLowerCase();
}

export function createHelmRouter(ctx: RegistryContext): Router {
  const router = Router();
  const read = readAccess(ctx.config);
  const write = writeAccess();

  router.get(
    "/index.yaml",
    read,
    asyncHandler(async (req, res) => {
      const baseUrl = guessBaseUrl(req, ctx.config.baseUrl);
      const registryUrl = `${baseUrl}/api/packages/${encodeURIComponent(ctx.config.owner)}/helm`;
      const entries: Record<string, unknown[]> = {};

      for (const pkg of ctx.store.listPackages(ctx.config.owner, "helm")) {
        for (const version of ctx.store.getVersions(pkg.id)) {
          const metadata = parseMetadata<ChartMetadata>(version.metadataJson);
          if (!metadata) continue;
          const record: Record<string, unknown> = {
            ...metadata,
            created: version.createdAt.toISOString(),
            urls: [`${registryUrl}/${encodeURIComponent(chartFilename(metadata))}`],
          };
          (entries[metadata.name] ??= []).push(record);
        }
      }

      const index = {
        apiVersion: "v1",
        entries,
        generated: new Date().toISOString(),
        serverInfo: {
          contextPath: `/api/packages/${encodeURIComponent(ctx.config.owner)}/helm`,
        },
      };

      res
        .status(200)
        .type("text/yaml; charset=utf-8")
        .send(stringifyYaml(index));
    }),
  );

  router.get(
    "/:filename",
    read,
    asyncHandler(async (req, res) => {
      const filename = param(req, "filename");
      const versions = ctx.store.findVersionsByFileName(ctx.config.owner, "helm", filename);
      if (versions.length !== 1) throw notFound("package file not found");

      const files = ctx.store.getFiles(versions[0].id);
      const file = files.find((entry) => entry.file.lowerName === filename.toLowerCase());
      if (!file) throw notFound("package file not found");

      serveBlob(res, ctx, file.blob, {
        filename: file.file.name,
        lastModified: file.file.createdAt,
      });
    }),
  );

  router.post(
    "/api/charts",
    write,
    asyncHandler(async (req, res) => {
      const hashed = await collectToHashedFile(req, ctx.config.tempDir, {
        maxBytes: ctx.config.maxUploadBytes,
      });

      let metadata: ChartMetadata;
      try {
        const entries = readTarGz(await readFile(hashed.path));
        const chart = entries.find(
          (entry) =>
            entry.type === "file" &&
            entry.name.split("/").pop() === "Chart.yaml" &&
            (entry.name.match(/\//g) ?? []).length === 1,
        );
        if (!chart) throw badRequest("Chart.yaml file is missing");
        metadata = parseChartFile(chart.content.toString("utf8"));
      } catch (err) {
        await hashed.dispose();
        throw err;
      }

      try {
        await ctx.store.createOrAddFile({
          owner: ctx.config.owner,
          type: "helm",
          name: metadata.name,
          version: metadata.version,
          metadata,
          file: { name: chartFilename(metadata), hashed, isLead: true },
          overwriteExistingFile: true,
        });
      } catch (err) {
        await hashed.dispose();
        throw err;
      }

      res.status(201).end();
    }),
  );

  router.post(
    "/api/prov",
    write,
    asyncHandler(async (req, res) => {
      const hashed = await collectToHashedFile(req, ctx.config.tempDir, {
        maxBytes: ctx.config.maxUploadBytes,
      });

      let metadata: ChartMetadata;
      try {
        const data = await readFile(hashed.path);
        metadata = parseProvenance(data.toString("utf8"));
      } catch (err) {
        await hashed.dispose();
        throw err;
      }

      try {
        await ctx.store.addFileToExistingVersion({
          owner: ctx.config.owner,
          type: "helm",
          name: metadata.name,
          version: metadata.version,
          file: { name: provenanceFilename(metadata), hashed, isLead: false },
          overwriteExistingFile: true,
        });
      } catch (err) {
        await hashed.dispose();
        throw err;
      }

      res.status(201).end();
    }),
  );

  return router;
}
