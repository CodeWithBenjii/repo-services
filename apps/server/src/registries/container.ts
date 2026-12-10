import { readFile } from "node:fs/promises";

import {
  collectToHashedFile,
  hashExistingFile,
  messageOf,
  sha256Hex,
  statusOf,
  type HashedFile,
} from "@repo-services/core";
import type { BlobRow, FileRow, VersionRow } from "@repo-services/db";
import { fetchUpstreamBuffer, fetchUpstreamFile, fetchUpstreamHead } from "@repo-services/proxy";
import { asyncHandler, guessBaseUrl, readRequestBody, sendJson } from "@repo-services/http";
import { Router, type Request, type Response } from "express";

import { type RegistryContext } from "../auth";
import { serveBlob, serveCacheEntry } from "../registry-helpers";
import { readCacheBody } from "../upstream";

const MAX_MANIFEST_SIZE = 10 * 1024 * 1024;
const MANIFEST_FILENAME = "manifest.json";
const UPLOAD_VERSION = "_upload";
const PROPERTY_REPOSITORY = "container.repository";
const PROPERTY_DIGEST = "container.digest";
const PROPERTY_MEDIA_TYPE = "container.mediatype";
const PROPERTY_TAGGED = "container.manifest.tagged";
const PROPERTY_MANIFEST_REFERENCE = "container.manifest.reference";

const IMAGE_PATTERN = /^[a-z0-9]+((\.|_|__|-+)[a-z0-9]+)*(\/[a-z0-9]+((\.|_|__|-+)[a-z0-9]+)*)*$/;
const REFERENCE_PATTERN = /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$/;
const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;

class OciError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "OciError";
  }
}

interface ManifestDescriptor {
  mediaType: string;
  digest: string;
  size?: number;
  platform?: { os?: string; architecture?: string; variant?: string };
}

interface ContainerMetadata {
  type: "oci";
  is_tagged: boolean;
  platform?: string;
  description?: string;
  authors?: string[];
  license?: string;
  project_url?: string;
  repository_url?: string;
  documentation_url?: string;
  labels?: Record<string, string>;
  layer_creation?: string[];
  manifests?: { platform: string; digest: string; size: number }[];
}

function isDigest(value: string): boolean {
  return DIGEST_PATTERN.test(value);
}

function isMediaTypeValid(value: string | undefined): value is string {
  if (!value) return false;
  return value.startsWith("application/vnd.docker.") || value.startsWith("application/vnd.oci.");
}

function isImageManifestMediaType(value: string | undefined): boolean {
  return (
    value === "application/vnd.oci.image.manifest.v1+json" ||
    value === "application/vnd.docker.distribution.manifest.v2+json"
  );
}

function isImageIndexMediaType(value: string | undefined): boolean {
  return (
    value === "application/vnd.oci.image.index.v1+json" ||
    value === "application/vnd.docker.distribution.manifest.list.v2+json"
  );
}

function ociHeaders(
  res: Response,
  status: number,
  options: {
    digest?: string;
    location?: string;
    range?: string;
    uploadId?: string;
    contentLength?: number;
  } = {},
): void {
  if (options.location) res.setHeader("Location", options.location);
  if (options.range) res.setHeader("Range", options.range);
  if (options.contentLength !== undefined) res.setHeader("Content-Length", String(options.contentLength));
  if (options.uploadId) res.setHeader("Docker-Upload-Uuid", options.uploadId);
  if (options.digest) {
    res.setHeader("Docker-Content-Digest", options.digest);
    res.setHeader("ETag", `"${options.digest}"`);
  }
  res.setHeader("Docker-Distribution-Api-Version", "registry/2.0");
  res.status(status);
}

function sendOciError(res: Response, error: unknown): void {
  const status = error instanceof OciError ? error.status : statusOf(error);
  const code = error instanceof OciError ? error.code : "UNKNOWN";
  ociHeaders(res, status);
  res
    .type("application/json")
    .send(JSON.stringify({ errors: [{ code, message: messageOf(error) }] }));
}

function containerHandler(handler: (req: Request, res: Response) => Promise<void>) {
  return asyncHandler(async (req, res) => {
    try {
      await handler(req, res);
    } catch (error) {
      sendOciError(res, error);
    }
  });
}

function ownerAndImage(ctx: RegistryContext, segments: string[]): { image: string; rest: string[] } {
  if (segments.length < 2) throw new OciError("NAME_UNKNOWN", "repository name not known", 404);
  const owner = segments[0].toLowerCase();
  if (owner !== ctx.config.ownerLower) throw new OciError("NAME_UNKNOWN", "repository name not known", 404);

  const parts = segments.slice(1);
  if (parts.length < 2) throw new OciError("NAME_UNKNOWN", "repository name not known", 404);

  for (const keyword of ["blobs", "manifests", "tags"]) {
    const index = parts.indexOf(keyword);
    if (index > 0) {
      const image = parts.slice(0, index).join("/");
      if (!IMAGE_PATTERN.test(image)) throw new OciError("NAME_INVALID", "invalid repository name", 400);
      return { image, rest: parts.slice(index) };
    }
  }

  throw new OciError("NAME_UNKNOWN", "repository name not known", 404);
}

function findImageBlob(
  ctx: RegistryContext,
  image: string,
  digest: string,
): { blob: BlobRow; file: FileRow } | undefined {
  if (!isDigest(digest)) return undefined;
  const pkg = ctx.store.getPackage(ctx.config.owner, "container", image);
  if (!pkg) return undefined;
  const blob = ctx.store.getBlobBySha256(digest.slice(7));
  if (!blob) return undefined;

  for (const version of ctx.store.getVersions(pkg.id, { includeInternal: true })) {
    const file = ctx.store.getFiles(version.id).find((entry) => entry.blob.id === blob.id);
    if (file) return { blob, file: file.file };
  }
  return undefined;
}

function manifestFile(ctx: RegistryContext, version: VersionRow): { file: FileRow; blob: BlobRow } | undefined {
  return ctx.store.getFile(version.id, MANIFEST_FILENAME);
}

function findManifests(
  ctx: RegistryContext,
  image: string,
  reference: string,
): { version: VersionRow; file: FileRow; blob: BlobRow }[] {
  const pkg = ctx.store.getPackage(ctx.config.owner, "container", image);
  if (!pkg) return [];

  if (isDigest(reference)) {
    const matches: { version: VersionRow; file: FileRow; blob: BlobRow }[] = [];
    for (const version of ctx.store.getVersions(pkg.id)) {
      const entry = manifestFile(ctx, version);
      if (!entry) continue;
      const digest = ctx.store.getProperty("file", entry.file.id, PROPERTY_DIGEST);
      if (digest === reference) matches.push({ version, ...entry });
    }
    return matches;
  }

  const version = ctx.store.getVersion(pkg.id, reference);
  if (!version) return [];
  if (ctx.store.getProperties("version", version.id, PROPERTY_TAGGED).length === 0) return [];

  const file = manifestFile(ctx, version);
  if (!file) return [];
  return [{ version, ...file }];
}

function findManifest(
  ctx: RegistryContext,
  image: string,
  reference: string,
): { version: VersionRow; file: FileRow; blob: BlobRow } | undefined {
  return findManifests(ctx, image, reference)[0];
}

async function saveImageBlob(
  ctx: RegistryContext,
  image: string,
  hashed: HashedFile,
): Promise<{ blob: BlobRow; file: FileRow }> {
  const blob = await ctx.store.saveBlob(hashed);
  const uploadVersion = ctx.store.ensureInternalVersion(
    ctx.config.owner,
    "container",
    image,
    UPLOAD_VERSION,
  );
  const file = ctx.store.addFileToVersion(uploadVersion.id, {
    name: `sha256_${blob.hashSha256}`,
    blobId: blob.id,
    isLead: false,
    overwrite: true,
  });
  ctx.store.setProperty("file", file.id, PROPERTY_DIGEST, `sha256:${blob.hashSha256}`);
  return { blob, file };
}

async function linkImageBlob(ctx: RegistryContext, image: string, blob: BlobRow): Promise<void> {
  const uploadVersion = ctx.store.ensureInternalVersion(
    ctx.config.owner,
    "container",
    image,
    UPLOAD_VERSION,
  );
  const file = ctx.store.addFileToVersion(uploadVersion.id, {
    name: `sha256_${blob.hashSha256}`,
    blobId: blob.id,
    isLead: false,
    overwrite: true,
  });
  ctx.store.setProperty("file", file.id, PROPERTY_DIGEST, `sha256:${blob.hashSha256}`);
}

async function imageConfigMetadata(
  ctx: RegistryContext,
  image: string,
  descriptor: ManifestDescriptor | undefined,
): Promise<Partial<ContainerMetadata>> {
  if (!descriptor || !isDigest(descriptor.digest)) return {};

  const found = findImageBlob(ctx, image, descriptor.digest);
  if (!found) return {};

  let config: Record<string, unknown>;
  try {
    config = JSON.parse(await readFile(ctx.content.blobPath(found.blob.hashSha256), "utf8")) as Record<
      string,
      unknown
    >;
  } catch {
    return {};
  }

  const os = typeof config.os === "string" ? config.os : "";
  const architecture = typeof config.architecture === "string" ? config.architecture : "";
  const variant = typeof config.variant === "string" ? config.variant : "";
  const platform =
    os && architecture ? [os, architecture, variant].filter(Boolean).join("/") : "unknown/unknown";

  const configSection = (config.config ?? {}) as Record<string, unknown>;
  const labels = (configSection.Labels ?? configSection.labels ?? {}) as Record<string, string>;

  const history = Array.isArray(config.history) ? (config.history as Record<string, unknown>[]) : [];
  const layerCreation = history
    .map((entry) => (typeof entry.created_by === "string" ? entry.created_by : ""))
    .map((command) => {
      const marker = command.indexOf("#(nop) ");
      return marker === -1 ? command : command.slice(marker + 7).trim();
    })
    .filter((command) => command.length > 0);

  const validUrl = (value: unknown): string | undefined => {
    if (typeof value !== "string") return undefined;
    try {
      const url = new URL(value);
      if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
      return value;
    } catch {
      return undefined;
    }
  };

  return {
    platform,
    license: typeof labels["org.opencontainers.image.licenses"] === "string"
      ? labels["org.opencontainers.image.licenses"]
      : undefined,
    project_url: validUrl(labels["org.opencontainers.image.url"]),
    repository_url: validUrl(labels["org.opencontainers.image.source"]),
    documentation_url: validUrl(labels["org.opencontainers.image.documentation"]),
    description: typeof labels["org.opencontainers.image.description"] === "string"
      ? labels["org.opencontainers.image.description"]
      : undefined,
    authors: typeof labels["org.opencontainers.image.authors"] === "string"
      ? [labels["org.opencontainers.image.authors"]]
      : undefined,
    labels,
    layer_creation: layerCreation,
  };
}

function parseContentRange(value: string | undefined): { start: number; end: number } | null {
  if (!value) return null;
  const match = value.match(/^(\d+)-(\d+)$/);
  if (!match) return null;
  return { start: Number(match[1]), end: Number(match[2]) };
}

const CONTAINER_ACCEPT = [
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/json",
].join(", ");

const containerTokens = new Map<string, { token: string; expiresAt: number }>();

function containerUpstream(ctx: RegistryContext) {
  return ctx.config.proxy.enabled ? ctx.config.proxy.container : undefined;
}

function upstreamRepo(ctx: RegistryContext, image: string): string {
  const upstream = containerUpstream(ctx)!;
  const parts = image.split("/");
  return parts.length === 1 ? `${upstream.namespace}/${image}` : image;
}

function authHeaders(token: string | null): Record<string, string> {
  return token ? { authorization: `Bearer ${token}` } : {};
}

function containerReference(reference: string): string {
  return encodeURIComponent(reference).replace(/%3A/gi, ":");
}

async function getContainerToken(
  ctx: RegistryContext,
  repo: string,
  force = false,
): Promise<string | null> {
  const upstream = containerUpstream(ctx);
  if (!upstream) return null;

  const key = `${upstream.tokenUrl}|${repo}|${upstream.username ?? ""}`;
  const cached = containerTokens.get(key);
  if (!force && cached && cached.expiresAt > Date.now()) return cached.token;

  const url = new URL(upstream.tokenUrl);
  url.searchParams.set("service", upstream.service);
  url.searchParams.set("scope", `repository:${repo}:pull`);

  const headers: Record<string, string> = {};
  if (upstream.username !== undefined) {
    headers.authorization = `Basic ${Buffer.from(`${upstream.username}:${upstream.password ?? ""}`).toString("base64")}`;
  }

  const result = await fetchUpstreamBuffer(url.toString(), {
    headers,
    timeoutMs: ctx.config.proxy.timeoutMs,
    maxBytes: 1024 * 1024,
  });
  if (result.status !== 200) return null;

  try {
    const data = JSON.parse(result.body.toString("utf8")) as {
      token?: string;
      access_token?: string;
      expires_in?: number;
    };
    const token = data.token ?? data.access_token;
    if (!token) return null;
    const ttl = Math.max(60_000, (data.expires_in ?? 300) * 1000 - 30_000);
    containerTokens.set(key, { token, expiresAt: Date.now() + ttl });
    return token;
  } catch {
    return null;
  }
}

async function proxyContainerManifest(
  ctx: RegistryContext,
  res: Response,
  image: string,
  reference: string,
  method: string,
): Promise<boolean> {
  const upstream = containerUpstream(ctx);
  if (!upstream) return false;

  const repo = upstreamRepo(ctx, image);
  const url = `${upstream.url}/v2/${repo}/manifests/${containerReference(reference)}`;
  const request = (token: string | null) =>
    fetchUpstreamBuffer(url, {
      headers: { ...authHeaders(token), accept: CONTAINER_ACCEPT },
      timeoutMs: ctx.config.proxy.timeoutMs,
      maxBytes: MAX_MANIFEST_SIZE,
    });

  let token = await getContainerToken(ctx, repo);
  let result = await request(token);
  if (result.status === 401) {
    token = await getContainerToken(ctx, repo, true);
    result = await request(token);
  }

  if (result.status === 404) return false;
  if (result.status < 200 || result.status >= 300) {
    throw new OciError("MANIFEST_UNKNOWN", `upstream responded with ${result.status}`, 502);
  }

  if (method === "HEAD") {
    res.setHeader("Content-Type", result.headers["content-type"] ?? "application/octet-stream");
    ociHeaders(res, 200, {
      digest: result.headers["docker-content-digest"] ?? `sha256:${sha256Hex(result.body)}`,
      contentLength: Number(result.headers["content-length"] ?? result.body.length),
    });
    res.end();
    return true;
  }

  const entry = await ctx.proxy.putBuffer(`container:manifest:${url}`, url, {
    status: 200,
    contentType: result.headers["content-type"] ?? "application/octet-stream",
    headers: result.headers,
    body: result.body,
    kind: isDigest(reference) ? "artifact" : "metadata",
  });

  serveCacheEntry(res, ctx, entry, {
    extraHeaders: {
      "Docker-Content-Digest": `sha256:${entry.blob.hashSha256}`,
      "Docker-Distribution-Api-Version": "registry/2.0",
    },
  });
  return true;
}

async function proxyContainerBlob(
  ctx: RegistryContext,
  res: Response,
  image: string,
  digest: string,
  method: string,
): Promise<boolean> {
  const upstream = containerUpstream(ctx);
  if (!upstream || !isDigest(digest)) return false;

  const repo = upstreamRepo(ctx, image);
  const url = `${upstream.url}/v2/${repo}/blobs/${digest}`;
  let token = await getContainerToken(ctx, repo);

  if (method === "HEAD") {
    let result = await fetchUpstreamHead(url, {
      headers: authHeaders(token),
      timeoutMs: ctx.config.proxy.timeoutMs,
    });
    if (result.status === 401) {
      token = await getContainerToken(ctx, repo, true);
      result = await fetchUpstreamHead(url, {
        headers: authHeaders(token),
        timeoutMs: ctx.config.proxy.timeoutMs,
      });
    }
    if (result.status !== 200) return false;

    res.setHeader("Content-Type", "application/octet-stream");
    ociHeaders(res, 200, {
      digest,
      contentLength: Number(result.headers["content-length"] ?? 0),
    });
    res.end();
    return true;
  }

  const request = (authToken: string | null) =>
    fetchUpstreamFile(url, {
      headers: authHeaders(authToken),
      timeoutMs: ctx.config.proxy.timeoutMs,
      maxBytes: ctx.config.proxy.maxEntryBytes,
      tempDir: ctx.config.tempDir,
    });

  let result = await request(token);
  if (result.status === 401) {
    await result.hashed?.dispose();
    token = await getContainerToken(ctx, repo, true);
    result = await request(token);
  }

  if (result.status !== 200 || !result.hashed) {
    await result.hashed?.dispose();
    return false;
  }

  const entry = await ctx.proxy.putFile(`container:blob:${url}`, url, {
    status: 200,
    contentType: "application/octet-stream",
    headers: result.headers,
    hashed: result.hashed,
    kind: "artifact",
  });

  serveCacheEntry(res, ctx, entry, {
    contentType: "application/octet-stream",
    extraHeaders: {
      "Docker-Content-Digest": digest,
      "Docker-Distribution-Api-Version": "registry/2.0",
    },
  });
  return true;
}

async function upstreamContainerTags(
  ctx: RegistryContext,
  image: string,
): Promise<string[] | null> {
  const upstream = containerUpstream(ctx);
  if (!upstream) return null;

  const repo = upstreamRepo(ctx, image);
  const url = `${upstream.url}/v2/${repo}/tags/list`;
  const request = (token: string | null) =>
    fetchUpstreamBuffer(url, {
      headers: authHeaders(token),
      timeoutMs: ctx.config.proxy.timeoutMs,
      maxBytes: 8 * 1024 * 1024,
    });

  let token = await getContainerToken(ctx, repo);
  let result = await request(token);
  if (result.status === 401) {
    token = await getContainerToken(ctx, repo, true);
    result = await request(token);
  }
  if (result.status !== 200) return null;

  try {
    const entry = await ctx.proxy.putBuffer(`container:tags:${url}`, url, {
      status: 200,
      contentType: "application/json",
      headers: result.headers,
      body: result.body,
      kind: "metadata",
    });
    const data = JSON.parse((await readCacheBody(ctx, entry)).toString("utf8")) as {
      tags?: unknown;
    };
    if (!Array.isArray(data.tags)) return [];
    return data.tags.filter((tag): tag is string => typeof tag === "string");
  } catch {
    return null;
  }
}

export function createContainerRouter(ctx: RegistryContext): Router {
  const router = Router();

  const baseUrlFor = (req: Request) => guessBaseUrl(req, ctx.config.baseUrl);
  const realm = (req: Request) => `${baseUrlFor(req)}/v2/token`;

  const access = (req: Request): { read: boolean; write: boolean } => {
    if (req.auth.authenticated) return { read: true, write: true };
    const header = req.get("authorization") ?? "";
    if (/^bearer anonymous$/i.test(header) && !ctx.config.requireAuthForRead) {
      return { read: true, write: false };
    }
    return { read: !ctx.config.requireAuthForRead, write: false };
  };

  const requireWrite = (req: Request, res: Response): boolean => {
    if (access(req).write) return true;
    res.append("WWW-Authenticate", `Bearer realm="${realm(req)}",service="container_registry",scope="*"`);
    res.append("WWW-Authenticate", `Basic realm="Repo Services"`);
    sendOciError(res, new OciError("UNAUTHORIZED", "authentication required", 401));
    return false;
  };

  router.use(
    containerHandler(async (req, res) => {
      const method = req.method.toUpperCase();
      const mutating = method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
      const permissions = access(req);

      if (!permissions.read) {
        res.append("WWW-Authenticate", `Bearer realm="${realm(req)}",service="container_registry",scope="*"`);
        res.append("WWW-Authenticate", `Basic realm="Repo Services"`);
        sendOciError(res, new OciError("UNAUTHORIZED", "authentication required", 401));
        return;
      }

      const rawPath = new URL(req.url, "http://localhost").pathname;
      const segments = rawPath
        .split("/")
        .filter((segment) => segment !== "")
        .map((segment) => decodeURIComponent(segment));

      if (segments.length === 0) {
        if (method !== "GET" && method !== "HEAD") throw new OciError("UNSUPPORTED", "method not allowed", 405);
        ociHeaders(res, 200);
        res.end();
        return;
      }

      if (segments.length === 1 && segments[0] === "token") {
        if (method === "POST") {
          res.status(404).end();
          return;
        }
        if (method !== "GET") throw new OciError("UNSUPPORTED", "method not allowed", 405);

        if (req.auth.authenticated) {
          sendJson(res, 200, { token: ctx.config.apiKey });
          return;
        }
        if (!ctx.config.requireAuthForRead) {
          sendJson(res, 200, { token: "anonymous" });
          return;
        }
        throw new OciError("UNAUTHORIZED", "authentication required", 401);
      }

      if (segments.length === 1 && segments[0] === "_catalog") {
        if (method !== "GET") throw new OciError("UNSUPPORTED", "method not allowed", 405);
        const limitValue = Number.parseInt(String(req.query.n ?? "100"), 10);
        const limit = Number.isFinite(limitValue) && limitValue > 0 && limitValue <= 100 ? limitValue : 100;
        const last = typeof req.query.last === "string" ? req.query.last : "";

        const names = ctx.store
          .listPackages(ctx.config.owner, "container")
          .map((pkg) => `${ctx.config.ownerLower}/${pkg.name}`)
          .sort();
        const filtered = last ? names.filter((name) => name > last) : names;
        const page = filtered.slice(0, limit);

        if (filtered.length >= limit && page.length > 0) {
          const query = new URLSearchParams({ n: String(limit), last: page[page.length - 1] });
          res.setHeader("Link", `</v2/_catalog?${query.toString()}>; rel="next"`);
        }

        sendJson(res, 200, { repositories: page });
        return;
      }

      if (mutating && !permissions.write) {
        requireWrite(req, res);
        return;
      }

      const { image, rest } = ownerAndImage(ctx, segments);
      const lowerOwner = ctx.config.ownerLower;
      const imageLocation = (suffix: string) => `/v2/${lowerOwner}/${image}/${suffix}`;

      if (rest[0] === "tags" && rest[1] === "list" && rest.length === 2) {
        if (method !== "GET") throw new OciError("UNSUPPORTED", "method not allowed", 405);

        const pkg = ctx.store.getPackage(ctx.config.owner, "container", image);
        const localTags = pkg
          ? ctx.store
              .getVersions(pkg.id)
              .filter(
                (version) =>
                  ctx.store.getProperties("version", version.id, PROPERTY_TAGGED).length > 0,
              )
              .map((version) => version.version)
          : [];

        const upstreamTags = await upstreamContainerTags(ctx, image);
        if (!pkg && upstreamTags === null) {
          throw new OciError("NAME_UNKNOWN", "repository name not known", 404);
        }

        const tags = [...new Set([...localTags, ...(upstreamTags ?? [])])].sort();

        const limitValue = req.query.n === undefined ? -1 : Number.parseInt(String(req.query.n), 10);
        const last = typeof req.query.last === "string" ? req.query.last : "";
        const filtered = last ? tags.filter((tag) => tag > last) : tags;
        const page = limitValue > 0 ? filtered.slice(0, limitValue) : filtered;

        if (page.length > 0 && (limitValue > 0 ? filtered.length > page.length : false)) {
          const query = new URLSearchParams();
          if (limitValue > 0) query.set("n", String(limitValue));
          query.set("last", page[page.length - 1]);
          res.setHeader("Link", `</v2/${lowerOwner}/${image}/tags/list?${query.toString()}>; rel="next"`);
        }

        sendJson(res, 200, { name: `${lowerOwner}/${image}`, tags: page });
        return;
      }

      if (rest[0] === "blobs" && rest[1] === "uploads") {
        if (rest.length === 2 && method === "POST") {
          const mount = typeof req.query.mount === "string" ? req.query.mount : "";
          const from = typeof req.query.from === "string" ? req.query.from : "";

          if (mount && isDigest(mount)) {
            const source = from
              ? findImageBlob(ctx, from.replace(new RegExp(`^${lowerOwner}/`), ""), mount)
              : undefined;
            const globalBlob = ctx.store.getBlobBySha256(mount.slice(7));
            const blob = source?.blob ?? globalBlob;

            if (blob) {
              await linkImageBlob(ctx, image, blob);
              ociHeaders(res, 201, {
                location: imageLocation(`blobs/${mount}`),
                digest: mount,
              });
              res.end();
              return;
            }
          }

          const digest = typeof req.query.digest === "string" ? req.query.digest : "";
          if (digest) {
            if (!isDigest(digest)) throw new OciError("DIGEST_INVALID", "provided digest did not match uploaded content", 400);
            const hashed = await collectToHashedFile(req, ctx.config.tempDir, {
              maxBytes: ctx.config.maxUploadBytes,
            });
            if (`sha256:${hashed.sha256}` !== digest) {
              await hashed.dispose();
              throw new OciError("DIGEST_INVALID", "provided digest did not match uploaded content", 400);
            }
            await saveImageBlob(ctx, image, hashed);
            ociHeaders(res, 201, {
              location: imageLocation(`blobs/${digest}`),
              digest,
            });
            res.end();
            return;
          }

          const uploadId = ctx.content.newUploadId();
          await ctx.content.appendUpload(uploadId, []);
          ociHeaders(res, 202, {
            location: imageLocation(`blobs/uploads/${uploadId}`),
            uploadId,
          });
          res.end();
          return;
        }

        if (rest.length === 3) {
          const uploadId = rest[2];
          const size = await ctx.content.uploadSize(uploadId);
          if (size === null) throw new OciError("BLOB_UPLOAD_UNKNOWN", "blob upload unknown to registry", 404);

          if (method === "GET") {
            ociHeaders(res, 204, {
              location: imageLocation(`blobs/uploads/${uploadId}`),
              uploadId,
              range: size > 0 ? `0-${size - 1}` : undefined,
            });
            res.end();
            return;
          }

          if (method === "PATCH") {
            const contentRange = parseContentRange(req.get("content-range"));
            if (req.get("content-range") && !contentRange) {
              throw new OciError("BLOB_UPLOAD_INVALID", "invalid content range", 400);
            }
            if (contentRange && contentRange.start !== size) {
              throw new OciError("BLOB_UPLOAD_INVALID", "invalid content range", 416);
            }
            if (!contentRange && size !== 0) {
              throw new OciError(
                "BLOB_UPLOAD_INVALID",
                "stream uploads after first write are not allowed",
                400,
              );
            }

            const newSize = await ctx.content.appendUpload(uploadId, req);
            if (newSize > ctx.config.maxUploadBytes) {
              await ctx.content.removeUpload(uploadId);
              throw new OciError("BLOB_UPLOAD_INVALID", "blob exceeds size limit", 413);
            }
            ociHeaders(res, 202, {
              location: imageLocation(`blobs/uploads/${uploadId}`),
              uploadId,
              range: newSize > 0 ? `0-${newSize - 1}` : undefined,
            });
            res.end();
            return;
          }

          if (method === "PUT") {
            const digest = typeof req.query.digest === "string" ? req.query.digest : "";
            if (!digest) throw new OciError("DIGEST_INVALID", "digest missing", 400);

            const newSize = await ctx.content.appendUpload(uploadId, req);
            if (newSize > ctx.config.maxUploadBytes) {
              await ctx.content.removeUpload(uploadId);
              throw new OciError("BLOB_UPLOAD_INVALID", "blob exceeds size limit", 413);
            }

            const hashed = await hashExistingFile(ctx.content.uploadPath(uploadId));
            if (`sha256:${hashed.sha256}` !== digest) {
              await hashed.dispose();
              throw new OciError("DIGEST_INVALID", "provided digest did not match uploaded content", 400);
            }

            await saveImageBlob(ctx, image, hashed);
            await ctx.content.removeUpload(uploadId);

            ociHeaders(res, 201, {
              location: imageLocation(`blobs/${digest}`),
              digest,
            });
            res.end();
            return;
          }

          if (method === "DELETE") {
            await ctx.content.removeUpload(uploadId);
            ociHeaders(res, 204);
            res.end();
            return;
          }

          throw new OciError("UNSUPPORTED", "method not allowed", 405);
        }
      }

      if (rest[0] === "blobs" && rest.length === 2) {
        const digest = rest[1];
        if (!isDigest(digest)) throw new OciError("DIGEST_INVALID", "invalid digest", 400);

        const found = findImageBlob(ctx, image, digest);
        if (!found) {
          if (method === "GET" || method === "HEAD") {
            if (await proxyContainerBlob(ctx, res, image, digest, method)) return;
          }
          throw new OciError("BLOB_UNKNOWN", "blob unknown to registry", 404);
        }

        if (method === "HEAD") {
          res.setHeader("Content-Type", "application/octet-stream");
          ociHeaders(res, 200, {
            digest,
            contentLength: found.blob.size,
          });
          res.end();
          return;
        }

        if (method === "GET") {
          ociHeaders(res, 200, { digest, contentLength: found.blob.size });
          serveBlob(res, ctx, found.blob, { contentType: "application/octet-stream" });
          return;
        }

        if (method === "DELETE") {
          const pkg = ctx.store.getPackage(ctx.config.owner, "container", image);
          if (pkg) {
            for (const version of ctx.store.getVersions(pkg.id, { includeInternal: true })) {
              for (const entry of ctx.store.getFiles(version.id)) {
                if (entry.blob.id === found.blob.id) ctx.store.deleteFile(entry.file.id);
              }
            }
          }
          ociHeaders(res, 202);
          res.end();
          return;
        }

        throw new OciError("UNSUPPORTED", "method not allowed", 405);
      }

      if (rest[0] === "manifests" && rest.length === 2) {
        const reference = rest[1];

        if (method === "PUT") {
          const body = await readRequestBody(req, MAX_MANIFEST_SIZE + 1);
          if (body.length > MAX_MANIFEST_SIZE) {
            throw new OciError("MANIFEST_INVALID", "manifest exceeds maximum size", 413);
          }

          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
          } catch {
            throw new OciError("MANIFEST_INVALID", "manifest is invalid", 400);
          }

          const declaredMediaType =
            typeof parsed.mediaType === "string" ? (parsed.mediaType as string) : undefined;
          const headerMediaType = req.get("content-type")?.split(";")[0].trim();
          const mediaType = isMediaTypeValid(headerMediaType)
            ? headerMediaType
            : isMediaTypeValid(declaredMediaType)
              ? declaredMediaType
              : undefined;

          if (!mediaType) throw new OciError("MANIFEST_INVALID", "MediaType not recognized", 400);
          if (parsed.schemaVersion !== 2) {
            throw new OciError("MANIFEST_INVALID", "Schema version is not supported", 400);
          }

          const isTagged = !isDigest(reference);
          if (isTagged && !REFERENCE_PATTERN.test(reference)) {
            throw new OciError("MANIFEST_INVALID", "Tag is invalid", 400);
          }

          let metadata: ContainerMetadata = { type: "oci", is_tagged: isTagged };

          if (isImageManifestMediaType(mediaType)) {
            const config = parsed.config as ManifestDescriptor | undefined;
            const layers = Array.isArray(parsed.layers) ? (parsed.layers as ManifestDescriptor[]) : [];
            const descriptors = [...(config ? [config] : []), ...layers];

            for (const descriptor of descriptors) {
              if (!descriptor || !isDigest(descriptor.digest)) {
                throw new OciError("MANIFEST_INVALID", "manifest contains an invalid digest", 400);
              }
              const found = findImageBlob(ctx, image, descriptor.digest);
              if (!found) throw new OciError("MANIFEST_BLOB_UNKNOWN", "blob unknown to registry", 404);
              if (descriptor.size !== undefined && descriptor.size !== found.blob.size) {
                throw new OciError("SIZE_INVALID", "blob size does not match", 400);
              }
            }

            metadata = { ...metadata, ...(await imageConfigMetadata(ctx, image, config)) };
          } else if (isImageIndexMediaType(mediaType)) {
            const manifests = Array.isArray(parsed.manifests)
              ? (parsed.manifests as ManifestDescriptor[])
              : [];
            metadata.manifests = [];

            for (const descriptor of manifests) {
              if (!descriptor || !isImageManifestMediaType(descriptor.mediaType)) {
                throw new OciError("MANIFEST_INVALID", "manifest is invalid", 400);
              }
              const found = findManifest(ctx, image, descriptor.digest);
              if (!found) throw new OciError("MANIFEST_BLOB_UNKNOWN", "manifest unknown to registry", 404);

              const platformParts = [
                descriptor.platform?.os ?? "unknown",
                descriptor.platform?.architecture ?? "unknown",
              ];
              if (descriptor.platform?.variant) platformParts.push(descriptor.platform.variant);

              metadata.manifests.push({
                platform: platformParts.join("/"),
                digest: descriptor.digest,
                size: found.blob.size,
              });
            }
          } else {
            throw new OciError("MANIFEST_INVALID", "manifest is invalid", 400);
          }

          const digest = `sha256:${sha256Hex(body)}`;
          const pkg = ctx.store.ensurePackage(ctx.config.owner, "container", image, {
            [PROPERTY_REPOSITORY]: `${lowerOwner}/${image}`,
          });

          const existing = ctx.store.getVersion(pkg.id, reference);
          if (existing) ctx.store.deleteVersion(existing.id);

          const hashed = await collectToHashedFile([body], ctx.config.tempDir, {
            maxBytes: MAX_MANIFEST_SIZE,
          });

          let created;
          try {
            created = await ctx.store.createVersion({
              owner: ctx.config.owner,
              type: "container",
              name: image,
              version: reference,
              metadata,
              file: { name: MANIFEST_FILENAME, hashed, isLead: true },
              versionProperties: {
                ...(isTagged ? { [PROPERTY_TAGGED]: "" } : {}),
                [PROPERTY_MANIFEST_REFERENCE]: metadata.manifests?.map((item) => item.digest) ?? [],
              },
            });
          } catch (error) {
            await hashed.dispose();
            throw error;
          }

          const file = created.file;
          ctx.store.setProperty("file", file.id, PROPERTY_DIGEST, digest);
          ctx.store.setProperty("file", file.id, PROPERTY_MEDIA_TYPE, mediaType);

          ociHeaders(res, 201, {
            location: imageLocation(`manifests/${reference}`),
            digest,
          });
          res.end();
          return;
        }

        const found = findManifest(ctx, image, reference);

        if (method === "HEAD" || method === "GET") {
          if (!found) {
            if (await proxyContainerManifest(ctx, res, image, reference, method)) return;
            throw new OciError("MANIFEST_UNKNOWN", "manifest unknown to registry", 404);
          }

          const metadata = ctx.store.getProperty("file", found.file.id, PROPERTY_MEDIA_TYPE);
          const contentType = isMediaTypeValid(metadata ?? undefined)
            ? metadata!
            : "application/octet-stream";
          const digest = ctx.store.getProperty("file", found.file.id, PROPERTY_DIGEST) ?? "";

          if (method === "HEAD") {
            res.setHeader("Content-Type", contentType);
            ociHeaders(res, 200, { digest, contentLength: found.blob.size });
            res.end();
            return;
          }

          ociHeaders(res, 200, { digest, contentLength: found.blob.size });
          serveBlob(res, ctx, found.blob, { contentType });
          return;
        }

        if (method === "DELETE") {
          const matches = findManifests(ctx, image, reference);
          if (matches.length === 0) throw new OciError("MANIFEST_UNKNOWN", "manifest unknown to registry", 404);
          for (const match of matches) ctx.store.deleteVersion(match.version.id);
          ociHeaders(res, 202);
          res.end();
          return;
        }

        throw new OciError("UNSUPPORTED", "method not allowed", 405);
      }

      throw new OciError("NAME_UNKNOWN", "repository name not known", 404);
    }),
  );

  return router;
}
