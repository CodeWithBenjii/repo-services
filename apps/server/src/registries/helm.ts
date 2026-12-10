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
import { proxyBuffer, readCacheBody, sendProxyFile } from "../upstream";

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

function helmUpstream(ctx: RegistryContext) {
  return ctx.config.proxy.enabled ? ctx.config.proxy.helm : undefined;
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
      const entries: Record<string, Record<string, any>[]> = {};

      const upstream = helmUpstream(ctx);
      if (upstream) {
        try {
          const url = `${upstream.url}/index.yaml`;
          const entry = await proxyBuffer(ctx, url, {
            cacheKey: `helm:index:${url}`,
            contentType: "text/yaml; charset=utf-8",
          });
          const parsed = parseYaml((await readCacheBody(ctx, entry)).toString("utf8")) as {
            entries?: Record<string, Record<string, any>[]>;
          };

          for (const [name, charts] of Object.entries(parsed.entries ?? {})) {
            for (const chart of charts ?? []) {
              const upstreamUrl = Array.isArray(chart.urls) ? chart.urls[0] : undefined;
              const filename =
                typeof upstreamUrl === "string"
                  ? upstreamUrl.split("/").pop() ?? `${name}-${chart.version}.tgz`
                  : `${name}-${chart.version}.tgz`;
              (entries[name] ??= []).push({
                ...chart,
                urls: [`${registryUrl}/${encodeURIComponent(filename)}`],
              });
            }
          }
        } catch {
          // serve local charts when the upstream index is unavailable
        }
      }

      for (const pkg of ctx.store.listPackages(ctx.config.owner, "helm")) {
        for (const version of ctx.store.getVersions(pkg.id)) {
          const metadata = parseMetadata<ChartMetadata>(version.metadataJson);
          if (!metadata) continue;
          const record: Record<string, unknown> = {
            ...metadata,
            created: version.createdAt.toISOString(),
            urls: [`${registryUrl}/${encodeURIComponent(chartFilename(metadata))}`],
          };
          const list = (entries[metadata.name] ??= []);
          const index = list.findIndex((chart) => chart.version === metadata.version);
          if (index >= 0) list[index] = record as Record<string, any>;
          else list.push(record as Record<string, any>);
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
      const file =
        versions.length === 1
          ? ctx.store
              .getFiles(versions[0].id)
              .find((entry) => entry.file.lowerName === filename.toLowerCase())
          : undefined;

      if (!file) {
        const upstream = helmUpstream(ctx);
        if (upstream) {
          const indexUrl = `${upstream.url}/index.yaml`;
          try {
            const entry = await proxyBuffer(ctx, indexUrl, {
              cacheKey: `helm:index:${indexUrl}`,
            });
            const parsed = parseYaml((await readCacheBody(ctx, entry)).toString("utf8")) as {
              entries?: Record<string, { urls?: string[] }[]>;
            };

            for (const charts of Object.values(parsed.entries ?? {})) {
              for (const chart of charts ?? []) {
                const url = chart.urls?.[0];
                if (typeof url !== "string") continue;
                if ((url.split("/").pop() ?? "") !== filename) continue;
                await sendProxyFile(ctx, res, url, {
                  cacheKey: `helm:chart:${url}`,
                  filename,
                });
                return;
              }
            }
          } catch {
            // fall through to 404
          }
        }
        throw notFound("package file not found");
      }

      await serveBlob(res, ctx, file.blob, {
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
