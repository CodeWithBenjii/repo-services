import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { gunzipSync, deflateSync, gzipSync } from "node:zlib";

import {
  badRequest,
  collectToHashedFile,
  notFound,
  readTar,
} from "@repo-services/core";
import {
  asyncHandler,
  readRequestBodyAsString,
  sendText,
} from "@repo-services/http";
import { Router, type Response } from "express";
import { parse as parseYaml } from "yaml";

import { readAccess, writeAccess, type RegistryContext } from "../auth";
import { marshal, RubyUserDef, RubyUserMarshal, type MarshalValue } from "../marshal";
import { param, parseMetadata, serveBlob } from "../registry-helpers";
import { sendProxyBuffer, sendProxyFile } from "../upstream";

const NAME_PATTERN = /^[\w.-]+$/;
const VERSION_PATTERN = /^[0-9]+(?:\.[0-9a-zA-Z]+)*(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function rubygemsUpstream(ctx: RegistryContext) {
  return ctx.config.proxy.enabled ? ctx.config.proxy.rubygems : undefined;
}

function hasLocalGems(ctx: RegistryContext): boolean {
  return ctx.store
    .listPackages(ctx.config.owner, "rubygems")
    .some((pkg) => ctx.store.getVersions(pkg.id).length > 0);
}

interface VersionRequirement {
  restriction: string;
  version: string;
}

interface RubyDependency {
  name: string;
  version: VersionRequirement[];
}

interface RubyMetadata {
  platform?: string;
  description?: string;
  summary?: string;
  authors?: string[];
  licenses?: string[];
  required_ruby_version?: VersionRequirement[];
  required_rubygems_version?: VersionRequirement[];
  project_url?: string;
  runtime_dependencies?: RubyDependency[];
  development_dependencies?: RubyDependency[];
}

interface RequirementField {
  requirements?: [string, { version?: string }][];
}

interface GemspecDependency {
  name?: string;
  requirement?: RequirementField;
  type?: string;
}

interface Gemspec {
  name?: string;
  version?: string | { version?: string };
  platform?: string;
  authors?: string[];
  description?: string;
  summary?: string;
  homepage?: string;
  licenses?: string[];
  required_ruby_version?: RequirementField;
  required_rubygems_version?: RequirementField;
  dependencies?: GemspecDependency[];
}

interface ParsedGem {
  name: string;
  version: string;
  metadata: RubyMetadata;
}

function error(res: Response, status: number, message: string): void {
  sendText(res, status, message);
}

function validUrl(value: string | undefined): string {
  if (!value) return "";
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return value;
  } catch {
    return "";
  }
}

function versionRequirements(field: RequirementField | undefined): VersionRequirement[] {
  const result: VersionRequirement[] = [];
  for (const item of field?.requirements ?? []) {
    if (!Array.isArray(item) || item.length !== 2) continue;
    const [restriction, value] = item;
    const version = value?.version;
    if (typeof restriction !== "string" || typeof version !== "string") continue;
    if (restriction === ">=" && version === "0") continue;
    result.push({ restriction, version });
  }
  return result;
}

function gemVersion(spec: Gemspec): string {
  if (typeof spec.version === "string") return spec.version;
  return spec.version?.version ?? "";
}

function parseGem(data: Buffer): ParsedGem {
  let entries;
  try {
    entries = readTar(data, { maxEntries: 10_000 });
  } catch {
    throw badRequest("package is invalid");
  }

  const metadataEntry = entries.find((entry) => entry.name === "metadata.gz");
  if (!metadataEntry) throw badRequest("metadata.gz file is missing");

  let spec: Gemspec;
  try {
    spec = parseYaml(gunzipSync(metadataEntry.content).toString("utf8")) as Gemspec;
  } catch {
    throw badRequest("package metadata is invalid");
  }

  if (!spec || typeof spec !== "object") throw badRequest("package metadata is invalid");
  if (!spec.name || !NAME_PATTERN.test(spec.name)) throw badRequest("package name is invalid");

  const version = gemVersion(spec);
  if (!VERSION_PATTERN.test(version)) throw badRequest("package version is invalid");

  const metadata: RubyMetadata = {
    platform: spec.platform,
    description: spec.description,
    summary: spec.summary,
    authors: spec.authors ?? [],
    licenses: spec.licenses ?? [],
    required_ruby_version: versionRequirements(spec.required_ruby_version),
    required_rubygems_version: versionRequirements(spec.required_rubygems_version),
    project_url: validUrl(spec.homepage),
    runtime_dependencies: [],
    development_dependencies: [],
  };

  for (const dependency of spec.dependencies ?? []) {
    const name = dependency.name;
    if (!name) continue;
    const entry: RubyDependency = { name, version: versionRequirements(dependency.requirement) };
    if (dependency.type === ":runtime") metadata.runtime_dependencies!.push(entry);
    else metadata.development_dependencies!.push(entry);
  }

  const values = [
    metadata.platform ?? "",
    ...(metadata.authors ?? []),
    ...(metadata.licenses ?? []),
    metadata.description ?? "",
    metadata.summary ?? "",
    metadata.project_url ?? "",
    ...(metadata.runtime_dependencies ?? []).flatMap((dependency) => [
      dependency.name,
      ...dependency.version.flatMap((requirement) => [requirement.restriction, requirement.version]),
    ]),
    ...(metadata.development_dependencies ?? []).flatMap((dependency) => [
      dependency.name,
      ...dependency.version.flatMap((requirement) => [requirement.restriction, requirement.version]),
    ]),
    ...(metadata.required_ruby_version ?? []).flatMap((requirement) => [
      requirement.restriction,
      requirement.version,
    ]),
    ...(metadata.required_rubygems_version ?? []).flatMap((requirement) => [
      requirement.restriction,
      requirement.version,
    ]),
  ];
  if (values.some((value) => value.includes("\r") || value.includes("\n"))) {
    throw badRequest("package metadata is invalid");
  }

  return { name: spec.name, version, metadata };
}

function gemFullFileName(name: string, version: string, platform: string | undefined): string {
  const base =
    !platform || platform === "ruby" ? `${name}-${version}` : `${name}-${version}-${platform}`;
  return `${base}.gem`.toLowerCase();
}

function formatRequirements(prefix: string, requirements: VersionRequirement[]): string {
  const list = requirements.length > 0 ? requirements : [{ restriction: ">=", version: "0" }];
  return prefix + list.map((requirement) => `${requirement.restriction} ${requirement.version}`).join("&");
}

function listVersion(metadata: RubyMetadata, version: string): string {
  if (metadata.platform && metadata.platform !== "ruby") return `${version}_${metadata.platform}`;
  return version;
}

export function createRubyGemsRouter(ctx: RegistryContext): Router {
  const router = Router();
  const read = readAccess(ctx.config);
  const write = writeAccess();

  const serveSpecs = (kind: "all" | "latest" | "prerelease") =>
    asyncHandler(async (req, res) => {
      const upstream = rubygemsUpstream(ctx);
      const upstreamUrl = upstream
        ? `${upstream.url}${new URL(req.url, "http://localhost").pathname}`
        : "";

      if (kind === "prerelease" && (!upstream || !hasLocalGems(ctx))) {
        if (upstream) {
          await sendProxyBuffer(ctx, res, upstreamUrl, {
            cacheKey: `rubygems:${upstreamUrl}`,
            contentType: "application/octet-stream",
          });
          return;
        }
        const payload = gzipSync(marshal([]));
        res.status(200).type("application/octet-stream").send(payload);
        return;
      }

      const versions = [] as { name: string; version: string; metadata: RubyMetadata }[];
      for (const pkg of ctx.store.listPackages(ctx.config.owner, "rubygems")) {
        const packageVersions = ctx.store.getVersions(pkg.id);
        if (packageVersions.length === 0) continue;

        const selected =
          kind === "latest"
            ? [
                [...packageVersions].sort(
                  (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
                ).at(-1)!,
              ]
            : packageVersions;

        for (const version of selected) {
          const metadata = parseMetadata<RubyMetadata>(version.metadataJson) ?? {};
          versions.push({ name: pkg.name, version: version.version, metadata });
        }
      }

      if (versions.length === 0 && upstream) {
        await sendProxyBuffer(ctx, res, upstreamUrl, {
          cacheKey: `rubygems:${upstreamUrl}`,
          contentType: "application/octet-stream",
        });
        return;
      }

      const specs: MarshalValue = versions.map((item) => [
        item.name,
        new RubyUserMarshal("Gem::Version", [item.version]),
        item.metadata.platform ?? "",
      ]);

      const filename = `${kind === "latest" ? "latest_specs.4.8" : "specs.4.8"}.gz`;
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.status(200).type("application/octet-stream").send(gzipSync(marshal(specs)));
    });

  router.get("/specs.4.8.gz", read, serveSpecs("all"));
  router.get("/latest_specs.4.8.gz", read, serveSpecs("latest"));
  router.get("/prerelease_specs.4.8.gz", read, serveSpecs("prerelease"));

  router.get(
    "/quick/Marshal.4.8/:filename",
    read,
    asyncHandler(async (req, res) => {
      const filename = param(req, "filename");
      if (!filename.endsWith(".gemspec.rz")) {
        res.status(501).end();
        return;
      }

      const gemName = `${filename.slice(0, -".gemspec.rz".length)}.gem`;
      const versions = ctx.store.findVersionsByFileName(ctx.config.owner, "rubygems", gemName);
      if (versions.length !== 1) {
        const upstream = rubygemsUpstream(ctx);
        if (upstream) {
          const url = `${upstream.url}${new URL(req.url, "http://localhost").pathname}`;
          await sendProxyBuffer(ctx, res, url, {
            cacheKey: `rubygems:${url}`,
            contentType: "application/octet-stream",
          });
          return;
        }
        throw notFound("package not found");
      }
      const version = versions[0];

      const files = ctx.store.getFiles(version.id);
      if (files.length === 0) throw notFound("package file not found");

      const metadata = parseMetadata<RubyMetadata>(version.metadataJson) ?? {};
      const pkg = ctx.store.getPackageById(version.packageId);
      const spec = new RubyUserDef("Gem::Specification", [
        "3.2.3",
        4,
        pkg?.name ?? "",
        new RubyUserMarshal("Gem::Version", [version.version]),
        null,
        metadata.summary ?? "",
        null,
        null,
        metadata.platform ?? "",
        [],
        null,
        "",
        metadata.authors ?? [],
        metadata.description ?? "",
        metadata.project_url ?? "",
        true,
        metadata.platform ?? "",
        null,
        metadata.licenses ?? [],
      ]);

      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.status(200).type("application/octet-stream").send(deflateSync(marshal(spec)));
    }),
  );

  router.get(
    "/gems/:filename",
    read,
    asyncHandler(async (req, res) => {
      const filename = param(req, "filename");
      const versions = ctx.store.findVersionsByFileName(ctx.config.owner, "rubygems", filename);
      const file =
        versions.length === 1
          ? ctx.store.getFiles(versions[0].id).find(
              (entry) => entry.file.lowerName === filename.toLowerCase(),
            )
          : undefined;

      if (!file) {
        const upstream = rubygemsUpstream(ctx);
        if (upstream) {
          const url = `${upstream.url}/gems/${encodeURIComponent(filename)}`;
          await sendProxyFile(ctx, res, url, {
            cacheKey: `rubygems:${url}`,
            filename,
          });
          return;
        }
        throw notFound(versions.length === 1 ? "package file not found" : "package not found");
      }

      await serveBlob(res, ctx, file.blob, {
        filename: file.file.name,
        lastModified: file.file.createdAt,
      });
    }),
  );

  const packageInfo = (packageName: string): string => {
    const versions = ctx.store.getVersionsByName(ctx.config.owner, "rubygems", packageName);
    if (versions.length === 0) throw notFound("package not found");

    let output = "---\n";
    for (const version of versions) {
      const metadata = parseMetadata<RubyMetadata>(version.metadataJson) ?? {};
      const files = ctx.store.getFiles(version.id);
      if (files.length === 0) continue;

      let line =
        metadata.platform && metadata.platform !== "ruby"
          ? `${version.version}-${metadata.platform} `
          : `${version.version} `;

      const dependencies = metadata.runtime_dependencies ?? [];
      dependencies.forEach((dependency, index) => {
        const prefix = `${index === 0 ? "" : ","}${dependency.name}:`;
        const list =
          dependency.version.length > 0
            ? dependency.version
            : [{ restriction: ">=", version: "0" }];
        line += prefix + list.map((item) => `${item.restriction} ${item.version}`).join("&");
      });

      line += `|checksum:${files[0].blob.hashSha256}`;
      if ((metadata.required_ruby_version ?? []).length > 0) {
        line += formatRequirements(",ruby:", metadata.required_ruby_version!);
      }
      if ((metadata.required_rubygems_version ?? []).length > 0) {
        line += formatRequirements(",rubygems:", metadata.required_rubygems_version!);
      }
      output += `${line}\n`;
    }
    return output;
  };

  router.get(
    "/info/:packagename",
    read,
    asyncHandler(async (req, res) => {
      const packageName = param(req, "packagename");
      const versions = ctx.store.getVersionsByName(ctx.config.owner, "rubygems", packageName);
      if (versions.length === 0) {
        const upstream = rubygemsUpstream(ctx);
        if (upstream) {
          const url = `${upstream.url}/info/${encodeURIComponent(packageName)}`;
          await sendProxyBuffer(ctx, res, url, {
            cacheKey: `rubygems:${url}`,
            contentType: "text/plain; charset=utf-8",
          });
          return;
        }
      }
      sendText(res, 200, packageInfo(packageName));
    }),
  );

  router.get(
    "/versions",
    read,
    asyncHandler(async (_req, res) => {
      if (!hasLocalGems(ctx)) {
        const upstream = rubygemsUpstream(ctx);
        if (upstream) {
          const url = `${upstream.url}/versions`;
          await sendProxyBuffer(ctx, res, url, {
            cacheKey: `rubygems:${url}`,
            contentType: "text/plain; charset=utf-8",
          });
          return;
        }
      }

      let output = "---\n";
      for (const pkg of ctx.store.listPackages(ctx.config.owner, "rubygems")) {
        const versions = ctx.store.getVersions(pkg.id);
        if (versions.length === 0) continue;

        const info = packageInfo(pkg.name);
        let line = `${pkg.name} `;
        versions.forEach((version, index) => {
          const metadata = parseMetadata<RubyMetadata>(version.metadataJson) ?? {};
          const separator = index === versions.length - 1 ? "" : ",";
          line += `${listVersion(metadata, version.version)}${separator}`;
        });
        line += ` ${createHash("md5").update(info).digest("hex")}`;
        output += `${line}\n`;
      }
      sendText(res, 200, output);
    }),
  );

  router.post(
    "/api/v1/gems",
    write,
    asyncHandler(async (req, res) => {
      const hashed = await collectToHashedFile(req, ctx.config.tempDir, {
        maxBytes: ctx.config.maxUploadBytes,
      });

      let parsed: ParsedGem;
      try {
        parsed = parseGem(await readFile(hashed.path));
      } catch (err) {
        await hashed.dispose();
        throw err;
      }

      try {
        await ctx.store.createVersion({
          owner: ctx.config.owner,
          type: "rubygems",
          name: parsed.name,
          version: parsed.version,
          metadata: parsed.metadata,
          file: {
            name: gemFullFileName(parsed.name, parsed.version, parsed.metadata.platform),
            hashed,
            isLead: true,
          },
        });
      } catch (err) {
        await hashed.dispose();
        throw err;
      }

      res.status(201).end();
    }),
  );

  router.delete(
    "/api/v1/gems/yank",
    write,
    asyncHandler(async (req, res) => {
      const body = await readRequestBodyAsString(req, 1024 * 1024);
      const form = new URLSearchParams(body);
      const name = form.get("gem_name") ?? "";
      const versionValue = form.get("version") ?? "";

      const version = ctx.store.getVersionByName(ctx.config.owner, "rubygems", name, versionValue);
      if (!version) {
        error(res, 404, "package not found");
        return;
      }

      ctx.store.deleteVersion(version.id);
      res.status(200).end();
    }),
  );

  return router;
}
