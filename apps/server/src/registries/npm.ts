import { createHash } from "node:crypto";

import {
  badRequest,
  collectToHashedFile,
  compareVersions,
  DuplicateError,
  isPrerelease,
  isValidSemver,
  notFound,
  readTarGz,
  sha256Hex,
} from "@repo-services/core";
import type { BlobRow, VersionRow } from "@repo-services/db";
import {
  asyncHandler,
  guessBaseUrl,
  readRequestBodyAsString,
  sendJson,
} from "@repo-services/http";
import { Router, type Request, type Response } from "express";

import type { RegistryContext } from "../auth";
import { parseMetadata, serveBlob } from "../registry-helpers";
import { proxyBuffer, readCacheBody, sendProxyBuffer, sendProxyFile } from "../upstream";

const TAG_PROPERTY = "npm.tag";
const NAME_PATTERN = /^(@[a-z0-9-][a-z0-9-._]*\/)?[a-z0-9-][a-z0-9-._]*$/;
const MAX_PUBLISH_BYTES = 256 * 1024 * 1024;
const MAX_DIST_TAG_BYTES = 4 * 1024;

interface NpmMetadata {
  scope?: string;
  name?: string;
  description?: string;
  author?: string;
  license?: string;
  project_url?: string;
  keywords?: string[];
  dependencies?: Record<string, string>;
  bundleDependencies?: string[];
  development_dependencies?: Record<string, string>;
  peer_dependencies?: Record<string, string>;
  peer_dependencies_meta?: Record<string, unknown>;
  optional_dependencies?: Record<string, string>;
  bin?: Record<string, string>;
  readme?: string;
  repository?: { type?: string; url?: string; directory?: string };
  has_install_script?: boolean;
  has_shrinkwrap?: boolean;
  engines?: Record<string, string>;
  cpu?: string[];
  os?: string[];
  libc?: string[];
  directories?: Record<string, string>;
  funding?: unknown;
  accept_dependencies?: Record<string, string>;
  deprecated?: string;
  gitea_tarball_path?: string;
}

interface PublishVersionBody {
  name?: string;
  version?: string;
  description?: string;
  author?: unknown;
  license?: unknown;
  homepage?: string;
  keywords?: string[];
  dependencies?: Record<string, string>;
  bundleDependencies?: string[];
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, unknown>;
  optionalDependencies?: Record<string, string>;
  bin?: unknown;
  readme?: string;
  repository?: unknown;
  engines?: Record<string, string>;
  cpu?: string[];
  os?: string[];
  libc?: string[];
  directories?: Record<string, string>;
  funding?: unknown;
  acceptDependencies?: Record<string, string>;
  deprecated?: string;
  dist?: { integrity?: string; shasum?: string; tarball?: string };
}

interface PublishBody {
  _id?: string;
  name?: string;
  "dist-tags"?: Record<string, string>;
  versions?: Record<string, PublishVersionBody>;
  _attachments?: Record<string, { content_type?: string; data?: string; length?: number }>;
}

function asRecord(value: unknown): Record<string, string> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string") result[key] = item;
  }
  return result;
}

function licenseName(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof (value as { type?: unknown }).type === "string") {
    return (value as { type: string }).type;
  }
  return undefined;
}

function userName(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["name", "username"]) {
      if (typeof record[key] === "string") return record[key] as string;
    }
  }
  return undefined;
}

function repository(value: unknown): { type: string; url: string; directory?: string } | undefined {
  if (typeof value === "string") return { type: "", url: value };
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const url = typeof record.url === "string" ? record.url : "";
    if (!url) return undefined;
    const result: { type: string; url: string; directory?: string } = {
      type: typeof record.type === "string" ? record.type : "",
      url,
    };
    if (typeof record.directory === "string") result.directory = record.directory;
    return result;
  }
  return undefined;
}

function binField(value: unknown, fallbackName: string): Record<string, string> | undefined {
  if (typeof value === "string") return { [fallbackName]: value };
  return asRecord(value);
}

function inspectTarball(data: Buffer): { hasShrinkwrap: boolean; hasInstallScript: boolean } {
  try {
    const entries = readTarGz(data, { maxEntries: 20_000 });
    let hasShrinkwrap = false;
    let hasGypFile = false;
    let gypfile: unknown;
    let scripts: Record<string, string> = {};

    for (const entry of entries) {
      const name = entry.name.replace(/^\.\//, "");
      if ((name.match(/\//g) ?? []).length !== 1) continue;
      if (name.endsWith("/npm-shrinkwrap.json")) {
        hasShrinkwrap = true;
      } else if (name.endsWith(".gyp")) {
        hasGypFile = true;
      } else if (name.endsWith("/package.json") && entry.size <= 1024 * 1024) {
        try {
          const pkg = JSON.parse(entry.content.toString("utf8")) as {
            scripts?: Record<string, string>;
            gypfile?: unknown;
          };
          scripts = pkg.scripts ?? {};
          gypfile = pkg.gypfile;
        } catch {
          // ignore malformed package.json in the tarball
        }
      }
    }

    const scriptText = [scripts.preinstall, scripts.install, scripts.postinstall]
      .filter(Boolean)
      .join("");
    return {
      hasShrinkwrap,
      hasInstallScript: scriptText.trim() !== "" || (hasGypFile && gypfile !== false),
    };
  } catch {
    return { hasShrinkwrap: false, hasInstallScript: false };
  }
}

function verifyIntegrity(integrity: string | undefined, data: Buffer): void {
  if (!integrity) throw badRequest("failed to validate integrity");
  const separator = integrity.indexOf("-");
  if (separator <= 0) throw badRequest("failed to validate integrity");
  const algorithm = integrity.slice(0, separator);
  const expected = integrity.slice(separator + 1);
  if (algorithm !== "sha1" && algorithm !== "sha512") {
    throw badRequest("failed to validate integrity");
  }
  const actual = createHash(algorithm).update(data).digest("base64");
  if (actual !== expected) throw badRequest("failed to validate integrity");
}

function base64(value: string): Buffer {
  try {
    return Buffer.from(value, "base64");
  } catch {
    throw badRequest("package attachment is invalid");
  }
}

function splitScopedName(fullName: string): { scope: string; name: string } {
  const parts = fullName.split("/");
  if (parts.length === 2 && parts[0].startsWith("@")) return { scope: parts[0], name: parts[1] };
  return { scope: "", name: fullName };
}

function parseNameSegments(segments: string[]): { name: string; rest: string[] } | null {
  if (segments.length === 0) return null;
  const first = segments[0];
  if (first.startsWith("@")) {
    if (first.includes("/")) return { name: first, rest: segments.slice(1) };
    if (segments.length < 2) return null;
    return { name: `${first}/${segments[1]}`, rest: segments.slice(2) };
  }
  return { name: first, rest: segments.slice(1) };
}

function registryUrl(ctx: RegistryContext, baseUrl: string): string {
  return `${baseUrl}/api/packages/${encodeURIComponent(ctx.config.owner)}/npm`;
}

function npmUpstream(ctx: RegistryContext): { url: string; token?: string } | undefined {
  return ctx.config.proxy.enabled ? ctx.config.proxy.npm : undefined;
}

function npmHeaders(ctx: RegistryContext): Record<string, string> {
  const upstream = npmUpstream(ctx);
  return upstream?.token ? { authorization: `Bearer ${upstream.token}` } : {};
}

function rewriteNpmDocument(
  document: unknown,
  registry: string,
  packageName: string,
): void {
  if (!document || typeof document !== "object") return;

  const tarballBase = `${registry}/${encodeURIComponent(packageName)}/-`;
  const rewrite = (version: Record<string, unknown>): void => {
    const dist = version.dist as Record<string, unknown> | undefined;
    if (!dist || typeof dist.tarball !== "string") return;
    const filename = dist.tarball.split("/").pop() ?? "";
    dist.tarball = `${tarballBase}/${encodeURIComponent(filename)}`;
  };

  const record = document as Record<string, unknown>;
  if (record.versions && typeof record.versions === "object") {
    for (const version of Object.values(record.versions as Record<string, unknown>)) {
      if (version && typeof version === "object") rewrite(version as Record<string, unknown>);
    }
  }
  if (record.dist) rewrite(record);
}

async function proxyNpmDocument(
  ctx: RegistryContext,
  req: Request,
  res: Response,
  packageName: string,
  suffix: string,
): Promise<void> {
  const upstream = npmUpstream(ctx);
  if (!upstream) throw notFound("package not found");

  const baseUrl = guessBaseUrl(req, ctx.config.baseUrl);
  const registry = registryUrl(ctx, baseUrl);
  const url = `${upstream.url}/${encodeURIComponent(packageName)}${suffix}`;

  await sendProxyBuffer(ctx, res, url, {
    cacheKey: `npm:${url}`,
    headers: npmHeaders(ctx),
    transform: (body) => {
      try {
        const parsed = JSON.parse(body.toString("utf8")) as unknown;
        rewriteNpmDocument(parsed, registry, packageName);
        return Buffer.from(JSON.stringify(parsed));
      } catch {
        return body;
      }
    },
  });
}

function tarballPath(name: string, filename: string, metadata: NpmMetadata): string {
  if (metadata.gitea_tarball_path) return metadata.gitea_tarball_path;
  return `${encodeURIComponent(name)}/-/${encodeURIComponent(filename)}`;
}

function createMetadataVersion(
  ctx: RegistryContext,
  baseUrl: string,
  packageName: string,
  version: VersionRow,
  fileName: string,
  blob: BlobRow,
  metadata: NpmMetadata,
): Record<string, unknown> {
  const result: Record<string, unknown> = {
    _id: `${packageName}@${version.version}`,
    name: packageName,
    version: version.version,
    description: metadata.description,
    author: { name: metadata.author ?? "" },
    maintainers: [{ name: ctx.config.owner }],
    dist: {
      shasum: blob.hashSha1,
      integrity: `sha512-${Buffer.from(blob.hashSha512, "hex").toString("base64")}`,
      tarball: `${registryUrl(ctx, baseUrl)}/${tarballPath(packageName, fileName, metadata)}`,
    },
  };

  const optional: Record<string, unknown> = {
    homepage: metadata.project_url,
    license: metadata.license,
    repository: metadata.repository,
    keywords: metadata.keywords,
    dependencies: metadata.dependencies,
    bundleDependencies: metadata.bundleDependencies,
    devDependencies: metadata.development_dependencies,
    peerDependencies: metadata.peer_dependencies,
    peerDependenciesMeta: metadata.peer_dependencies_meta,
    bin: metadata.bin,
    optionalDependencies: metadata.optional_dependencies,
    hasInstallScript: metadata.has_install_script || undefined,
    _hasShrinkwrap: metadata.has_shrinkwrap || undefined,
    engines: metadata.engines,
    cpu: metadata.cpu,
    os: metadata.os,
    libc: metadata.libc,
    directories: metadata.directories,
    funding: metadata.funding,
    acceptDependencies: metadata.accept_dependencies,
    deprecated: metadata.deprecated,
    readme: metadata.readme,
  };

  for (const [key, value] of Object.entries(optional)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    if (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0) continue;
    result[key] = value;
  }

  return result;
}

interface VersionDescriptor {
  version: VersionRow;
  fileName: string;
  blob: BlobRow;
  metadata: NpmMetadata;
  tags: string[];
}

function describeVersions(ctx: RegistryContext, versions: VersionRow[]): VersionDescriptor[] {
  const result: VersionDescriptor[] = [];

  for (const version of versions) {
    const files = ctx.store.getFiles(version.id);
    if (files.length === 0) continue;
    const tags = ctx.store
      .getProperties("version", version.id, TAG_PROPERTY)
      .map((property) => property.value);

    result.push({
      version,
      fileName: files[0].file.name,
      blob: files[0].blob,
      metadata: parseMetadata<NpmMetadata>(version.metadataJson) ?? {},
      tags,
    });
  }

  return result.sort((a, b) => compareVersions(a.version.version, b.version.version));
}

function buildPackument(
  ctx: RegistryContext,
  baseUrl: string,
  packageName: string,
  descriptors: VersionDescriptor[],
): Record<string, unknown> {
  const versions: Record<string, unknown> = {};
  const distTags: Record<string, string> = {};
  const times: Record<string, string> = {};
  let latest: VersionDescriptor | undefined;

  for (const descriptor of descriptors) {
    const key = descriptor.version.version;
    versions[key] = createMetadataVersion(
      ctx,
      baseUrl,
      packageName,
      descriptor.version,
      descriptor.fileName,
      descriptor.blob,
      descriptor.metadata,
    );
    times[key] = descriptor.version.createdAt.toISOString();

    for (const tag of descriptor.tags) {
      distTags[tag] = key;
      if (tag === "latest") latest = descriptor;
    }
  }

  if (descriptors.length > 0) {
    times.created = descriptors[0].version.createdAt.toISOString();
    times.modified = descriptors[descriptors.length - 1].version.createdAt.toISOString();
  }

  if (!latest && descriptors.length > 0) {
    latest = [...descriptors].reverse().find((item) => !isPrerelease(item.version.version)) ?? descriptors[descriptors.length - 1];
    distTags.latest = latest.version.version;
  }

  const metadata = latest?.metadata ?? {};
  const result: Record<string, unknown> = {
    _id: packageName,
    name: packageName,
    description: metadata.description,
    "dist-tags": distTags,
    versions,
    maintainers: [{ name: ctx.config.owner }],
    time: times,
    author: { name: metadata.author ?? "" },
  };

  const optional: Record<string, unknown> = {
    readme: metadata.readme,
    homepage: metadata.project_url,
    keywords: metadata.keywords,
    license: metadata.license,
    repository: metadata.repository,
  };
  for (const [key, value] of Object.entries(optional)) {
    if (value === undefined || value === null) continue;
    result[key] = value;
  }

  return result;
}

function findDescriptorByFilename(ctx: RegistryContext, filename: string): VersionDescriptor | null {
  const versions = ctx.store.findVersionsByFileName(ctx.config.owner, "npm", filename);
  if (versions.length !== 1) return null;
  const files = ctx.store.getFiles(versions[0].id);
  if (files.length === 0) return null;
  return {
    version: versions[0],
    fileName: files[0].file.name,
    blob: files[0].blob,
    metadata: parseMetadata<NpmMetadata>(versions[0].metadataJson) ?? {},
    tags: [],
  };
}

function packageNameFromSegments(segments: string[]): { name: string; rest: string[] } {
  const parsed = parseNameSegments(segments);
  if (!parsed) throw notFound("package not found");
  return parsed;
}

function serveMetadata(res: Response, body: unknown): void {
  const json = JSON.stringify(body);
  const etag = `W/"${sha256Hex(Buffer.from(json))}"`;
  if (res.req.get("if-none-match") === etag) {
    res.status(304).end();
    return;
  }
  res.setHeader("ETag", etag);
  if (res.req.method.toUpperCase() === "HEAD") {
    res.status(200).type("application/json; charset=utf-8").end();
    return;
  }
  res.status(200).type("application/json; charset=utf-8").send(json);
}

function handleDeprecation(context: RegistryContext, body: PublishBody): void {
  const packageName = body.name;
  if (!packageName || !NAME_PATTERN.test(packageName)) throw badRequest("package name is invalid");
  const pkg = context.store.getPackage(context.config.owner, "npm", packageName);
  if (!pkg) throw notFound("package not found");

  for (const [versionValue, manifest] of Object.entries(body.versions ?? {})) {
    if (!manifest || !("deprecated" in manifest)) continue;
    const version = context.store.getVersion(pkg.id, versionValue);
    if (!version) continue;
    const metadata = parseMetadata<NpmMetadata>(version.metadataJson) ?? {};
    metadata.deprecated = manifest.deprecated ?? "";
    context.store.updateVersionMetadata(version.id, metadata);
  }
}

export function createNpmRouter(ctx: RegistryContext): Router {
  const router = Router();

  router.use(
    asyncHandler(async (req: Request, res: Response) => {
      const method = req.method.toUpperCase();
      const isRead = method === "GET" || method === "HEAD";
      const mutating = method === "PUT" || method === "POST" || method === "DELETE" || method === "PATCH";

      if (mutating && !req.auth.authenticated) {
        res.setHeader("WWW-Authenticate", `Basic realm="Repo Services"`);
        res.status(401).json({ error: "authentication required" });
        return;
      }
      if (!mutating && ctx.config.requireAuthForRead && !req.auth.authenticated) {
        res.setHeader("WWW-Authenticate", `Basic realm="Repo Services"`);
        res.status(401).json({ error: "authentication required" });
        return;
      }

      const rawPath = new URL(req.url, "http://localhost").pathname;
      const segments = rawPath
        .split("/")
        .filter((segment) => segment !== "")
        .map((segment) => decodeURIComponent(segment));

      const baseUrl = guessBaseUrl(req, ctx.config.baseUrl);

      if (segments[0] === "-" && segments[1] === "ping") {
        sendJson(res, 200, {});
        return;
      }
      if (segments[0] === "-" && segments[1] === "whoami") {
        sendJson(res, 200, { username: ctx.config.owner });
        return;
      }
      if (segments[0] === "-" && segments[1] === "v1" && segments[2] === "search") {
        await handleSearch(ctx, req, res, baseUrl);
        return;
      }

      if (segments[0] === "-" && segments[1] === "package") {
        const parsed = packageNameFromSegments(segments.slice(2));
        if (parsed.rest[0] !== "dist-tags") throw notFound("not found");
        const pkg = ctx.store.getPackage(ctx.config.owner, "npm", parsed.name);
        if (!pkg) {
          if (isRead && parsed.rest.length === 1) {
            const upstream = npmUpstream(ctx);
            if (upstream) {
              const url = `${upstream.url}/-/package/${encodeURIComponent(parsed.name)}/dist-tags`;
              await sendProxyBuffer(ctx, res, url, {
                cacheKey: `npm:${url}`,
                headers: npmHeaders(ctx),
              });
              return;
            }
          }
          throw notFound("package not found");
        }

        if (isRead && parsed.rest.length === 1) {
          const tags: Record<string, string> = {};
          for (const version of ctx.store.getVersions(pkg.id)) {
            for (const property of ctx.store.getProperties("version", version.id, TAG_PROPERTY)) {
              tags[property.value] = version.version;
            }
          }
          if (!("latest" in tags)) {
            const descriptors = describeVersions(ctx, ctx.store.getVersions(pkg.id));
            if (descriptors.length > 0) {
              const packument = buildPackument(ctx, baseUrl, pkg.name, descriptors);
              sendJson(res, 200, packument["dist-tags"]);
              return;
            }
          }
          sendJson(res, 200, tags);
          return;
        }

        if (method === "PUT" && parsed.rest.length === 2) {
          const tag = parsed.rest[1];
          const body = (await readRequestBodyAsString(req, MAX_DIST_TAG_BYTES)).trim();
          if (body.length > MAX_DIST_TAG_BYTES) throw badRequest("request body too large");
          const versionValue = body.replace(/^"|"$/g, "");
          const version = ctx.store.getVersion(pkg.id, versionValue);
          if (!version) throw notFound("package version not found");
          validateTag(tag);
          ctx.store.replaceVersionTag(pkg.id, TAG_PROPERTY, version.id, tag);
          res.status(200).end();
          return;
        }

        if (method === "DELETE" && parsed.rest.length === 2) {
          const tag = parsed.rest[1];
          validateTag(tag);
          ctx.store.replaceVersionTag(pkg.id, TAG_PROPERTY, null, tag);
          res.status(200).end();
          return;
        }

        throw notFound("not found");
      }

      const { name, rest } = packageNameFromSegments(segments);

      if (method === "PUT" && rest.length === 0) {
        let body: PublishBody;
        try {
          body = JSON.parse(await readRequestBodyAsString(req, MAX_PUBLISH_BYTES)) as PublishBody;
        } catch (error) {
          if (error instanceof SyntaxError) throw badRequest("package is invalid");
          throw error;
        }

        const attachments = body._attachments ?? {};
        if (Object.keys(attachments).length === 0) {
          handleDeprecation(ctx, body);
          res.status(200).end();
          return;
        }

        const entries = Object.entries(body.versions ?? {});
        if (entries.length === 0) throw badRequest("package is invalid");
        const [versionKey, manifest] = entries[0];

        const publishName = manifest.name ?? versionKey;
        if (!NAME_PATTERN.test(publishName) || publishName.trim() !== publishName || publishName.length > 214) {
          throw badRequest("package name is invalid");
        }
        if (!isValidSemver(manifest.version ?? versionKey)) throw badRequest("package version is invalid");

        const attachment =
          attachments[`${publishName}-${manifest.version}.tgz`] ??
          (Object.keys(attachments).length === 1 ? Object.values(attachments)[0] : undefined);
        if (!attachment?.data) throw badRequest("package attachment is invalid");

        const data = base64(attachment.data);
        verifyIntegrity(manifest.dist?.integrity, data);

        const { scope, name: unscopedName } = splitScopedName(publishName);
        const scan = inspectTarball(data);
        const filename = `${unscopedName}-${manifest.version}.tgz`.toLowerCase();

        const metadata: NpmMetadata = {
          scope: scope || undefined,
          name: unscopedName,
          description: manifest.description,
          author: userName(manifest.author),
          license: licenseName(manifest.license),
          project_url: manifest.homepage,
          keywords: manifest.keywords,
          dependencies: manifest.dependencies,
          bundleDependencies: manifest.bundleDependencies,
          development_dependencies: manifest.devDependencies,
          peer_dependencies: manifest.peerDependencies,
          peer_dependencies_meta: manifest.peerDependenciesMeta,
          optional_dependencies: manifest.optionalDependencies,
          bin: binField(manifest.bin, unscopedName),
          readme: manifest.readme,
          repository: repository(manifest.repository),
          has_install_script: scan.hasInstallScript,
          has_shrinkwrap: scan.hasShrinkwrap,
          engines: manifest.engines,
          cpu: manifest.cpu,
          os: manifest.os,
          libc: manifest.libc,
          directories: manifest.directories,
          funding: manifest.funding,
          accept_dependencies: manifest.acceptDependencies,
          deprecated: manifest.deprecated,
          gitea_tarball_path: `${encodeURIComponent(publishName)}/-/${encodeURIComponent(filename)}`,
        };

        const hashed = await collectToHashedFile([data], ctx.config.tempDir, {
          maxBytes: ctx.config.maxUploadBytes,
        });

        let created;
        try {
          created = await ctx.store.createVersion({
            owner: ctx.config.owner,
            type: "npm",
            name: publishName,
            version: manifest.version ?? versionKey,
            metadata,
            file: { name: filename, hashed, isLead: true },
          });
        } catch (error) {
          if (error instanceof DuplicateError) throw error;
          throw error;
        }

        for (const tag of Object.keys(body["dist-tags"] ?? {})) {
          validateTag(tag);
          ctx.store.replaceVersionTag(created.package.id, TAG_PROPERTY, created.version.id, tag);
        }

        res.status(201).end();
        return;
      }

      if (isRead && rest.length === 0) {
        const pkg = ctx.store.getPackage(ctx.config.owner, "npm", name);
        if (!pkg) {
          await proxyNpmDocument(ctx, req, res, name, "");
          return;
        }
        const descriptors = describeVersions(ctx, ctx.store.getVersions(pkg.id));
        if (descriptors.length === 0) throw notFound("package not found");
        serveMetadata(res, buildPackument(ctx, baseUrl, pkg.name, descriptors));
        return;
      }

      if (isRead && rest.length === 1 && rest[0] !== "-") {
        const requested = rest[0];
        const pkg = ctx.store.getPackage(ctx.config.owner, "npm", name);
        if (!pkg) {
          await proxyNpmDocument(ctx, req, res, name, `/${encodeURIComponent(requested)}`);
          return;
        }

        let version: VersionRow | undefined;
        if (isValidSemver(requested)) {
          version = ctx.store.getVersion(pkg.id, requested);
        } else {
          version = ctx.store.getVersionByTag(pkg.id, TAG_PROPERTY, requested);
        }

        if (!version) {
          if (requested === "latest") {
            const descriptors = describeVersions(ctx, ctx.store.getVersions(pkg.id));
            if (descriptors.length > 0) {
              const packument = buildPackument(ctx, baseUrl, pkg.name, descriptors) as {
                "dist-tags": Record<string, string>;
                versions: Record<string, unknown>;
              };
              const latestVersion = packument["dist-tags"].latest;
              sendJson(res, 200, packument.versions[latestVersion]);
              return;
            }
          }
          await proxyNpmDocument(ctx, req, res, name, `/${encodeURIComponent(requested)}`);
          return;
        }

        const files = ctx.store.getFiles(version.id);
        if (files.length === 0) throw notFound("package file not found");
        const metadata = parseMetadata<NpmMetadata>(version.metadataJson) ?? {};
        serveMetadata(
          res,
          createMetadataVersion(ctx, baseUrl, pkg.name, version, files[0].file.name, files[0].blob, metadata),
        );
        return;
      }

      if (isRead && rest[0] === "-" && (rest.length === 2 || rest.length === 3)) {
        const filename = rest[rest.length - 1];
        const descriptor = findDescriptorByFilename(ctx, filename);
        if (!descriptor) {
          const upstream = npmUpstream(ctx);
          if (upstream) {
            const url = `${upstream.url}/${encodeURIComponent(name)}/-/${encodeURIComponent(filename)}`;
            await sendProxyFile(ctx, res, url, {
              cacheKey: `npm:${url}`,
              headers: npmHeaders(ctx),
              filename,
            });
            return;
          }
          throw notFound("package file not found");
        }
        await serveBlob(res, ctx, descriptor.blob, {
          filename: descriptor.fileName,
          lastModified: descriptor.version.createdAt,
        });
        return;
      }

      if (method === "DELETE") {
        if (rest[0] === "-rev") {
          const pkg = ctx.store.getPackage(ctx.config.owner, "npm", name);
          if (!pkg) throw notFound("package not found");
          ctx.store.deletePackage(pkg.id);
          res.status(200).end();
          return;
        }

        const revisionIndex = rest.indexOf("-rev");
        if (revisionIndex > 0) {
          const filename = rest[revisionIndex - 1];
          const descriptor = findDescriptorByFilename(ctx, filename);
          if (!descriptor) throw notFound("package version not found");
          ctx.store.deleteVersion(descriptor.version.id);
          res.status(200).end();
          return;
        }
      }

      if (method === "PUT" && rest[0] === "-rev") {
        res.status(200).end();
        return;
      }

      throw notFound("not found");

    }),
  );

  return router;
}

function validateTag(tag: string): void {
  if (!tag || isValidSemver(tag)) throw badRequest("The tag name is invalid");
}

async function handleSearch(
  ctx: RegistryContext,
  req: Request,
  res: Response,
  baseUrl: string,
): Promise<void> {
  const text = typeof req.query.text === "string" ? req.query.text.trim() : "";
  const from = Number.parseInt(String(req.query.from ?? "0"), 10) || 0;
  const size = Number.parseInt(String(req.query.size ?? "20"), 10) || 20;

  const packages = ctx.store.listPackages(ctx.config.owner, "npm", text || undefined);
  const objects: Record<string, any>[] = [];
  const localNames = new Set<string>();

  for (const pkg of packages) {
    const versions = ctx.store.getVersions(pkg.id);
    if (versions.length === 0) continue;
    const latest = [...versions].sort((a, b) => compareVersions(a.version, b.version)).at(-1);
    if (!latest) continue;
    const metadata = parseMetadata<NpmMetadata>(latest.metadataJson) ?? {};
    const { scope, name: unscopedName } = splitScopedName(pkg.name);
    localNames.add(pkg.name);

    objects.push({
      package: {
        scope: scope || "unscoped",
        name: unscopedName,
        version: latest.version,
        date: latest.createdAt.toISOString(),
        description: metadata.description,
        author: { name: metadata.author ?? "" },
        publisher: { name: ctx.config.owner },
        maintainers: [],
        keywords: metadata.keywords,
        links: {
          npm: registryUrl(ctx, baseUrl),
          homepage: metadata.project_url,
        },
      },
    });
  }

  const upstream = npmUpstream(ctx);
  if (upstream) {
    const params = new URLSearchParams({ text, from: "0", size: String(Math.max(size, 20)) });
    const url = `${upstream.url}/-/v1/search?${params.toString()}`;
    try {
      const entry = await proxyBuffer(ctx, url, {
        cacheKey: `npm:${url}`,
        headers: npmHeaders(ctx),
        transform: (body) => {
          try {
            const parsed = JSON.parse(body.toString("utf8")) as {
              objects?: Record<string, any>[];
            };
            for (const object of parsed.objects ?? []) {
              if (object?.package?.links) {
                object.package.links.npm = registryUrl(ctx, baseUrl);
              }
            }
            return Buffer.from(JSON.stringify(parsed));
          } catch {
            return body;
          }
        },
      });

      const body = await readCacheBody(ctx, entry);
      const parsed = JSON.parse(body.toString("utf8")) as {
        objects?: Record<string, any>[];
        total?: number;
      };

      for (const object of parsed.objects ?? []) {
        const item = object.package;
        if (!item) continue;
        const fullName =
          item.scope && item.scope !== "unscoped" ? `${item.scope}/${item.name}` : item.name;
        if (localNames.has(fullName)) continue;
        objects.push(object);
        localNames.add(fullName);
      }

      sendJson(res, 200, {
        objects: objects.slice(from, from + size),
        total: objects.length + Number(parsed.total ?? 0) - (parsed.objects?.length ?? 0),
      });
      return;
    } catch {
      // fall back to locally cached packages when the upstream is unavailable
    }
  }

  sendJson(res, 200, { objects: objects.slice(from, from + size), total: objects.length });
}
