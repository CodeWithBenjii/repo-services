import {
  badRequest,
  collectToHashedFile,
  isValidSemver,
  messageOf,
  notFound,
  requireSemver,
  statusOf,
} from "@repo-services/core";
import { asyncHandler, guessBaseUrl, readRequestBody, sendJson, sendText } from "@repo-services/http";
import { Router, type Request, type Response } from "express";

import { readAccess, writeAccess, type RegistryContext } from "../auth";
import { param, parseMetadata, serveBlob } from "../registry-helpers";

const NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9-_]{0,63}$/;
const YANKED_PROPERTY = "cargo.yanked";

interface CargoDependency {
  name: string;
  req: string;
  features: string[];
  optional: boolean;
  default_features: boolean;
  target: string | null;
  kind: string;
  registry: string | null;
  package: string | null;
}

interface CargoMetadata {
  dependencies: CargoDependency[];
  features: Record<string, string[]>;
  authors: string[];
  description: string;
  documentation_url: string;
  project_url: string;
  readme: string;
  keywords: string[];
  categories: string[];
  license: string;
  repository_url: string;
  links: string;
}

interface CargoIndexEntry {
  name: string;
  vers: string;
  deps: CargoDependency[];
  cksum: string;
  features: Record<string, string[]>;
  yanked: boolean;
  links?: string;
}

function cargoHandler(
  handler: (req: Request, res: Response) => Promise<void>,
) {
  return asyncHandler(async (req, res) => {
    try {
      await handler(req, res);
    } catch (error) {
      sendJson(res, statusOf(error), {
        ok: false,
        errors: [{ detail: messageOf(error) }],
      });
    }
  });
}

function buildConfig(ctx: RegistryContext, baseUrl: string) {
  const root = `${baseUrl}/api/packages/${encodeURIComponent(ctx.config.owner)}/cargo`;
  return {
    dl: `${root}/api/v1/crates`,
    api: root,
    "auth-required": ctx.config.requireAuthForRead,
  };
}

export function createCargoRouter(ctx: RegistryContext): Router {
  const router = Router();
  const read = readAccess(ctx.config);
  const write = writeAccess();

  router.get(
    "/config.json",
    read,
    cargoHandler(async (req, res) => {
      sendJson(res, 200, buildConfig(ctx, guessBaseUrl(req, ctx.config.baseUrl)));
    }),
  );

  const serveIndex = () =>
    cargoHandler(async (req, res) => {
      const name = param(req, "package");
      const pkg = ctx.store.getPackage(ctx.config.owner, "cargo", name);
      if (!pkg) throw notFound("package not found");

      const lines: string[] = [];
      for (const version of ctx.store.getVersions(pkg.id)) {
        const files = ctx.store.getFiles(version.id);
        if (files.length === 0) continue;

        const metadata = parseMetadata<CargoMetadata>(version.metadataJson) ?? {
          dependencies: [],
          features: {},
          links: "",
        };
        const yanked = ctx.store.getProperty("version", version.id, YANKED_PROPERTY) === "true";

        const entry: CargoIndexEntry = {
          name: pkg.name,
          vers: version.version,
          deps: metadata.dependencies ?? [],
          cksum: files[0].blob.hashSha256,
          features: metadata.features ?? {},
          yanked,
        };
        if (metadata.links) entry.links = metadata.links;
        lines.push(JSON.stringify(entry));
      }

      if (lines.length === 0) throw notFound("package not found");
      sendText(res, 200, `${lines.join("\n")}\n`);
    });

  router.get("/1/:package", read, serveIndex());
  router.get("/2/:package", read, serveIndex());
  router.get("/3/:_/:package", read, serveIndex());

  router.get(
    "/api/v1/crates",
    read,
    cargoHandler(async (req, res) => {
      const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
      const page = Math.max(Number.parseInt(String(req.query.page ?? "1"), 10) || 1, 1);
      const perPage = Number.parseInt(String(req.query.per_page ?? "10"), 10) || 10;

      const crates = [] as { name: string; max_version: string; description: string }[];
      for (const pkg of ctx.store.listPackages(ctx.config.owner, "cargo", query || undefined)) {
        const versions = ctx.store.getVersions(pkg.id);
        if (versions.length === 0) continue;
        const latest = [...versions].sort(
          (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
        ).at(-1)!;
        const metadata = parseMetadata<CargoMetadata>(latest.metadataJson);
        crates.push({
          name: pkg.name,
          max_version: latest.version,
          description: metadata?.description ?? "",
        });
      }

      const start = (page - 1) * perPage;
      sendJson(res, 200, {
        crates: crates.slice(start, start + perPage),
        meta: { total: crates.length },
      });
    }),
  );

  router.get(
    "/api/v1/crates/:package/owners",
    read,
    cargoHandler(async (req, res) => {
      const pkg = ctx.store.getPackage(ctx.config.owner, "cargo", param(req, "package"));
      if (!pkg) throw notFound("package not found");
      sendJson(res, 200, {
        users: [{ id: 1, login: ctx.config.owner, name: ctx.config.owner }],
      });
    }),
  );

  router.get(
    "/api/v1/crates/:package/:version/download",
    read,
    cargoHandler(async (req, res) => {
      const version = ctx.store.getVersionByName(
        ctx.config.owner,
        "cargo",
        param(req, "package"),
        param(req, "version"),
      );
      if (!version) throw notFound("package not found");

      const filename = `${param(req, "package")}-${param(req, "version")}.crate`.toLowerCase();
      const file = ctx.store.getFile(version.id, filename);
      if (!file) throw notFound("package file not found");

      serveBlob(res, ctx, file.blob, {
        contentType: "application/gzip",
        filename: file.file.name,
        lastModified: file.file.createdAt,
      });
    }),
  );

  router.put(
    "/api/v1/crates/new",
    write,
    cargoHandler(async (req, res) => {
      const body = await readRequestBody(req, ctx.config.maxUploadBytes + 100 * 1024 * 1024);

      if (body.length < 8) throw badRequest("package is invalid");
      const metadataLength = body.readUInt32LE(0);
      if (metadataLength > body.length - 8) throw badRequest("package is invalid");

      let uploaded: {
        name?: string;
        vers?: string;
        deps?: {
          name?: string;
          version_req?: string;
          features?: string[];
          optional?: boolean;
          default_features?: boolean;
          target?: string | null;
          kind?: string;
          registry?: string | null;
          explicit_name_in_toml?: string;
        }[];
        features?: Record<string, string[]>;
        authors?: string[];
        description?: string;
        documentation?: string;
        homepage?: string;
        readme?: string;
        keywords?: string[];
        categories?: string[];
        license?: string;
        repository?: string;
        links?: string;
      };

      try {
        uploaded = JSON.parse(
          body.subarray(4, 4 + metadataLength).toString("utf8"),
        ) as typeof uploaded;
      } catch {
        throw badRequest("package metadata is invalid");
      }

      const crateOffset = 4 + metadataLength;
      if (crateOffset + 4 > body.length) throw badRequest("package content is invalid");
      const crateLength = body.readUInt32LE(crateOffset);
      const contentStart = crateOffset + 4;
      if (contentStart + crateLength > body.length) throw badRequest("package content is invalid");
      const content = body.subarray(contentStart, contentStart + crateLength);

      if (!uploaded.name || !NAME_PATTERN.test(uploaded.name)) {
        throw badRequest("package name is invalid");
      }
      const version = uploaded.vers;
      if (!version || !isValidSemver(version)) throw badRequest("package version is invalid");
      requireSemver(version);

      const dependencies: CargoDependency[] = (uploaded.deps ?? []).map((dependency) => {
        const explicit = dependency.explicit_name_in_toml ?? "";
        return {
          name: explicit || (dependency.name ?? ""),
          req: dependency.version_req ?? "",
          features: dependency.features ?? [],
          optional: dependency.optional ?? false,
          default_features: dependency.default_features ?? false,
          target: dependency.target ?? null,
          kind: dependency.kind ?? "normal",
          registry: dependency.registry ?? null,
          package: explicit ? (dependency.name ?? null) : null,
        };
      });

      const metadata: CargoMetadata = {
        dependencies,
        features: uploaded.features ?? {},
        authors: uploaded.authors ?? [],
        description: uploaded.description ?? "",
        documentation_url: uploaded.documentation ?? "",
        project_url: uploaded.homepage ?? "",
        readme: uploaded.readme ?? "",
        keywords: uploaded.keywords ?? [],
        categories: uploaded.categories ?? [],
        license: uploaded.license ?? "",
        repository_url: uploaded.repository ?? "",
        links: uploaded.links ?? "",
      };

      const hashed = await collectToHashedFile([content], ctx.config.tempDir, {
        maxBytes: ctx.config.maxUploadBytes,
      });

      try {
        await ctx.store.createVersion({
          owner: ctx.config.owner,
          type: "cargo",
          name: uploaded.name,
          version,
          metadata,
          file: { name: `${uploaded.name}-${version}.crate`.toLowerCase(), hashed, isLead: true },
          versionProperties: { [YANKED_PROPERTY]: "false" },
        });
      } catch (error) {
        await hashed.dispose();
        throw error;
      }

      sendJson(res, 200, { ok: true });
    }),
  );

  const yank = (value: boolean) =>
    cargoHandler(async (req, res) => {
      const version = ctx.store.getVersionByName(
        ctx.config.owner,
        "cargo",
        param(req, "package"),
        param(req, "version"),
      );
      if (!version) throw notFound("package not found");

      ctx.store.setProperty("version", version.id, YANKED_PROPERTY, String(value));
      sendJson(res, 200, { ok: true });
    });

  router.put("/api/v1/crates/:package/:version/yank", write, yank(true));
  router.put("/api/v1/crates/:package/:version/unyank", write, yank(false));

  router.get("/:first/:second/:package", read, serveIndex());

  return router;
}
