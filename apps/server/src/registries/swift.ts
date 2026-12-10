import {
  badRequest,
  collectToHashedFile,
  compareVersions,
  messageOf,
  notFound,
  readZip,
  RegistryError,
  requireSemver,
  statusOf,
  type ZipEntry,
} from "@repo-services/core";
import { asyncHandler, guessBaseUrl, sendJson } from "@repo-services/http";
import { Router, type Response } from "express";

import { fetchUpstreamBuffer } from "@repo-services/proxy";

import type { RegistryContext } from "../auth";
import { readMultipart } from "../multipart";
import { parseMetadata, serveBlob, serveCacheEntry } from "../registry-helpers";
import { proxyBuffer, sendProxyBuffer, sendProxyFile } from "../upstream";

const ACCEPT_JSON = "application/vnd.swift.registry.v1+json";
const ACCEPT_SWIFT = "application/vnd.swift.registry.v1+swift";
const ACCEPT_ZIP = "application/vnd.swift.registry.v1+zip";

const SCOPE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/;
const NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9-_]{0,99}$/;
const MANIFEST_PATTERN = /^Package(?:@swift-(\d+(?:\.\d+)?(?:\.\d+)?))?\.swift$/;
const TOOLS_VERSION_PATTERN = /^\/\/ swift-tools-version:(\d+(?:\.\d+)?(?:\.\d+)?)/;
const SWIFT_VERSION_PATTERN = /^\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const MAX_MANIFEST_FILE_SIZE = 128 * 1024;
const MAX_MANIFEST_FILES = 64;
const MAX_MANIFEST_SIZE = MAX_MANIFEST_FILES * MAX_MANIFEST_FILE_SIZE;

const PROPERTY_SCOPE = "swift.scope";
const PROPERTY_NAME = "swift.name";
const PROPERTY_REPOSITORY_URL = "swift.repository_url";

function swiftUpstream(ctx: RegistryContext) {
  return ctx.config.proxy.enabled ? ctx.config.proxy.swift : undefined;
}

interface SwiftManifest {
  content: string;
  tools_version?: string;
}

interface SwiftPerson {
  "@type"?: string;
  name?: string;
  givenName?: string;
  middleName?: string;
  familyName?: string;
}

interface SwiftMetadata {
  description?: string;
  keywords?: string[];
  repository_url?: string;
  license?: string;
  license_url?: string;
  author: SwiftPerson;
  manifests: Record<string, SwiftManifest>;
}

interface SoftwareSourceCode {
  "@context"?: string[];
  "@type"?: string;
  name?: string;
  version?: string;
  description?: string;
  keywords?: string[];
  codeRepository?: string;
  license?: string;
  licenseURL?: string;
  author?: SwiftPerson;
  repositoryURLs?: string[];
}

interface ParsedSwiftPackage {
  metadata: SwiftMetadata;
  repositoryUrls: string[];
}

function requireSwiftVersion(value: string, label = "version"): void {
  if (!SWIFT_VERSION_PATTERN.test(value)) throw badRequest(`invalid ${label}: ${value}`);
}

function trimSwiftVersion(value: string): string {
  const core = value.split(/[-+]/, 1)[0];
  const [major, minor, patch] = core.split(".");
  return patch && patch !== "0" ? `${major}.${minor}.${patch}` : `${major}.${minor}`;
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

function personName(person: SwiftPerson): string {
  return [person.givenName, person.middleName, person.familyName].filter(Boolean).join(" ");
}

function parseSwiftPackage(archive: Buffer, metadataFile: Buffer | undefined): ParsedSwiftPackage {
  let entries: ZipEntry[];
  try {
    entries = readZip(archive, { maxTotalBytes: 512 * 1024 * 1024 });
  } catch {
    throw badRequest("package is invalid");
  }

  let manifestDir = "";
  let manifestDepth = Number.POSITIVE_INFINITY;
  let manifestFiles: ZipEntry[] = [];

  for (const entry of entries) {
    const basename = entry.name.split("/").pop() ?? "";
    if (!MANIFEST_PATTERN.test(basename)) continue;

    const dir = entry.name.split("/").slice(0, -1).join("/");
    const depth = (entry.name.match(/\//g) ?? []).length;

    if (!manifestFiles.length || depth < manifestDepth || (depth === manifestDepth && dir < manifestDir)) {
      manifestDir = dir;
      manifestDepth = depth;
      manifestFiles = [entry];
    } else if (dir === manifestDir) {
      manifestFiles.push(entry);
    }
  }

  if (manifestFiles.length > MAX_MANIFEST_FILES) throw badRequest("Package.swift files are too large");
  if (manifestFiles.reduce((total, entry) => total + entry.size, 0) > MAX_MANIFEST_SIZE) {
    throw badRequest("Package.swift files are too large");
  }

  const metadata: SwiftMetadata = { author: {}, manifests: {} };

  for (const entry of manifestFiles) {
    if (entry.size > MAX_MANIFEST_FILE_SIZE) throw badRequest("Package.swift file is too large");
    const basename = entry.name.split("/").pop() ?? "";
    const match = basename.match(MANIFEST_PATTERN);
    if (!match) continue;

    const content = entry.content.toString("utf8");
    const manifest: SwiftManifest = { content };

    const manifestVersion = match[1];
    let key = "";
    if (manifestVersion) {
      requireSwiftVersion(manifestVersion, "manifest version");
      key = trimSwiftVersion(manifestVersion);
    }

    const toolsMatch = content.match(TOOLS_VERSION_PATTERN);
    if (toolsMatch) {
      requireSwiftVersion(toolsMatch[1], "manifest version");
      manifest.tools_version = trimSwiftVersion(toolsMatch[1]);
    }

    metadata.manifests[key] = manifest;
  }

  if (!metadata.manifests[""]) throw badRequest("Package.swift file is missing");

  const repositoryUrls: string[] = [];
  if (metadataFile) {
    let source: SoftwareSourceCode;
    try {
      source = JSON.parse(metadataFile.toString("utf8")) as SoftwareSourceCode;
    } catch {
      throw badRequest("metadata is invalid");
    }

    metadata.description = source.description;
    metadata.keywords = source.keywords;
    metadata.license = source.license;
    metadata.license_url = validUrl(source.licenseURL);
    metadata.repository_url = validUrl(source.codeRepository);
    repositoryUrls.push(...(source.repositoryURLs ?? []).filter((url) => typeof url === "string"));

    if (source.author) {
      const author: SwiftPerson = {
        name: source.author.name,
        givenName: source.author.givenName,
        middleName: source.author.middleName,
        familyName: source.author.familyName,
      };
      if (!author.name) author.name = personName(author);
      metadata.author = author;
    }
  }

  return { metadata, repositoryUrls };
}

function sendHeaders(
  res: Response,
  options: { contentType?: string; digest?: string; location?: string; link?: string } = {},
): void {
  if (options.contentType) res.setHeader("Content-Type", options.contentType);
  if (options.digest) res.setHeader("Digest", `sha256=${options.digest}`);
  if (options.location) res.setHeader("Location", options.location);
  if (options.link) res.setHeader("Link", options.link);
  res.setHeader("Content-Version", "1");
}

function sendProblem(res: Response, error: unknown): void {
  const status = statusOf(error);
  sendHeaders(res, { contentType: "application/problem+json" });
  res
    .status(status)
    .type("application/problem+json")
    .send(JSON.stringify({ status, detail: messageOf(error) }));
}

function swiftHandler(handler: (req: import("express").Request, res: Response) => Promise<void>) {
  return asyncHandler(async (req, res) => {
    try {
      await handler(req, res);
    } catch (error) {
      sendProblem(res, error);
    }
  });
}

function checkAccept(req: import("express").Request, res: Response, required: string): boolean {
  const accept = req.get("accept");
  if (accept && accept !== required) {
    sendProblem(res, badRequest(`Unexpected accept header. Should be '${required}'.`));
    return false;
  }
  return true;
}

export function createSwiftRouter(ctx: RegistryContext): Router {
  const router = Router();

  router.use(
    swiftHandler(async (req, res) => {
      const method = req.method.toUpperCase();
      const isRead = method === "GET" || method === "HEAD";
      const rawPath = new URL(req.url, "http://localhost").pathname;
      const segments = rawPath
        .split("/")
        .filter((segment) => segment !== "")
        .map((segment) => decodeURIComponent(segment));

      const baseUrl = guessBaseUrl(req, ctx.config.baseUrl);
      const registryBase = `${baseUrl}/api/packages/${encodeURIComponent(ctx.config.owner)}/swift`;

      if (method === "POST" && (segments.length === 0 || (segments.length === 1 && segments[0] === "login"))) {
        if (!req.auth.authenticated) throw new RegistryError("authentication required", 401);
        sendHeaders(res);
        res.status(200).end();
        return;
      }

      if (isRead && segments.length === 1 && segments[0] === "identifiers") {
        if (!checkAccept(req, res, ACCEPT_JSON)) return;
        const url = typeof req.query.url === "string" ? req.query.url.trim() : "";
        if (!url) throw badRequest("url is required");

        const versions = ctx.store.findVersionsByProperty(
          ctx.config.owner,
          "swift",
          PROPERTY_REPOSITORY_URL,
          url,
        );
        const identifiers = [
          ...new Set(
            versions
              .map((version) => ctx.store.getPackageById(version.packageId)?.name)
              .filter((name): name is string => Boolean(name)),
          ),
        ];
        if (identifiers.length === 0) {
          const upstream = swiftUpstream(ctx);
          if (upstream) {
            const target = `${upstream.url}/identifiers?url=${encodeURIComponent(url)}`;
            await sendProxyBuffer(ctx, res, target, {
              cacheKey: `swift:${target}`,
              headers: { accept: ACCEPT_JSON },
              contentType: ACCEPT_JSON,
            });
            return;
          }
          throw notFound("package not found");
        }

        sendHeaders(res);
        sendJson(res, 200, { identifiers });
        return;
      }

      if (segments.length < 2) throw notFound("not found");

      const scope = segments[0];
      let name = segments[1];
      const rest = segments.slice(2);

      if (rest.length === 0 && name.endsWith(".json")) name = name.slice(0, -5);

      if (!SCOPE_PATTERN.test(scope) || !NAME_PATTERN.test(name)) throw badRequest("invalid package identifier");

      const packageId = `${scope}.${name}`;

      if (method === "PUT" && rest.length === 1) {
        if (!req.auth.authenticated) throw new RegistryError("authentication required", 401);
        if (!checkAccept(req, res, ACCEPT_JSON)) return;

        const version = rest[0];
        requireSemver(version);

        const { files, fields } = await readMultipart(req, {
          maxFileBytes: ctx.config.maxUploadBytes,
          maxTotalBytes: ctx.config.maxUploadBytes + 8 * 1024 * 1024,
        });

        const archive = files.get("source-archive");
        if (!archive) throw badRequest("unable to read source-archive file");

        const metadataFile =
          files.get("metadata") ??
          (fields.get("metadata") ? Buffer.from(fields.get("metadata")!, "utf8") : undefined);

        const parsed = parseSwiftPackage(archive, metadataFile);
        const hashed = await collectToHashedFile([archive], ctx.config.tempDir, {
          maxBytes: ctx.config.maxUploadBytes,
        });

        try {
          await ctx.store.createVersion({
            owner: ctx.config.owner,
            type: "swift",
            name: packageId,
            version,
            metadata: parsed.metadata,
            file: { name: `${name}-${version}.zip`, hashed, isLead: true },
            packageProperties: { [PROPERTY_SCOPE]: scope, [PROPERTY_NAME]: name },
            versionProperties: { [PROPERTY_REPOSITORY_URL]: parsed.repositoryUrls },
          });
        } catch (error) {
          await hashed.dispose();
          throw error;
        }

        sendHeaders(res);
        res.status(201).end();
        return;
      }

      if (isRead && rest.length === 0) {
        if (!checkAccept(req, res, ACCEPT_JSON)) return;

        const versions = ctx.store.getVersionsByName(ctx.config.owner, "swift", packageId);
        if (versions.length === 0) {
          const upstream = swiftUpstream(ctx);
          if (upstream) {
            const target = `${upstream.url}/${encodeURIComponent(scope)}/${encodeURIComponent(name)}`;
            const entry = await proxyBuffer(ctx, target, {
              cacheKey: `swift:${target}`,
              headers: { accept: ACCEPT_JSON },
              contentType: ACCEPT_JSON,
              transform: (body) => {
                try {
                  const parsed = JSON.parse(body.toString("utf8")) as {
                    releases?: Record<string, { url?: string }>;
                  };
                  for (const [version, release] of Object.entries(parsed.releases ?? {})) {
                    if (release && typeof release === "object") {
                      release.url = `${registryBase}/${encodeURIComponent(scope)}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
                    }
                  }
                  return Buffer.from(JSON.stringify(parsed));
                } catch {
                  return body;
                }
              },
            });
            await serveCacheEntry(res, ctx, entry, { contentType: ACCEPT_JSON });
            return;
          }
          throw notFound("package not found");
        }

        const sorted = [...versions].sort((a, b) => compareVersions(a.version, b.version));

        const releases: Record<string, { url: string }> = {};
        for (const version of sorted) {
          releases[version.version] = {
            url: `${registryBase}/${encodeURIComponent(scope)}/${encodeURIComponent(name)}/${encodeURIComponent(version.version)}`,
          };
        }

        const latest = sorted[sorted.length - 1];
        sendHeaders(res, {
          link: `<${registryBase}/${encodeURIComponent(scope)}/${encodeURIComponent(name)}/${encodeURIComponent(latest.version)}>; rel="latest-version"`,
        });
        sendJson(res, 200, { releases });
        return;
      }

      if (isRead && rest.length === 1) {
        const requested = rest[0];
        if (requested.endsWith(".zip")) {
          if (!checkAccept(req, res, ACCEPT_ZIP)) return;
          const versionValue = requested.slice(0, -4);
          const version = ctx.store.getVersionByName(ctx.config.owner, "swift", packageId, versionValue);
          const files = version ? ctx.store.getFiles(version.id) : [];

          if (files.length === 0) {
            const upstream = swiftUpstream(ctx);
            if (upstream) {
              const target = `${upstream.url}/${encodeURIComponent(scope)}/${encodeURIComponent(name)}/${encodeURIComponent(versionValue)}.zip`;
              await sendProxyFile(ctx, res, target, {
                cacheKey: `swift:${target}`,
                headers: { accept: ACCEPT_ZIP },
                contentType: "application/zip",
                filename: `${name}-${versionValue}.zip`,
              });
              return;
            }
            throw notFound(version ? "package file not found" : "package not found");
          }

          sendHeaders(res, { digest: files[0].blob.hashSha256 });
          await serveBlob(res, ctx, files[0].blob, {
            contentType: "application/zip",
            filename: files[0].file.name,
            lastModified: files[0].file.createdAt,
          });
          return;
        }

        if (!checkAccept(req, res, ACCEPT_JSON)) return;
        const versionValue = requested.endsWith(".json") ? requested.slice(0, -5) : requested;
        const version = ctx.store.getVersionByName(ctx.config.owner, "swift", packageId, versionValue);
        const files = version ? ctx.store.getFiles(version.id) : [];

        if (files.length === 0) {
          const upstream = swiftUpstream(ctx);
          if (upstream) {
            const target = `${upstream.url}/${encodeURIComponent(scope)}/${encodeURIComponent(name)}/${encodeURIComponent(versionValue)}`;
            await sendProxyBuffer(ctx, res, target, {
              cacheKey: `swift:${target}`,
              headers: { accept: ACCEPT_JSON },
              contentType: ACCEPT_JSON,
            });
            return;
          }
          throw notFound(version ? "package file not found" : "package not found");
        }

        if (!version) throw notFound("package not found");

        const metadata = parseMetadata<SwiftMetadata>(version.metadataJson) ?? { author: {}, manifests: {} };
        const repositoryUrls = ctx.store
          .getProperties("version", version.id, PROPERTY_REPOSITORY_URL)
          .map((property) => property.value);

        const author =
          metadata.author.name ||
          metadata.author.givenName ||
          metadata.author.middleName ||
          metadata.author.familyName
            ? metadata.author
            : undefined;

        sendHeaders(res);
        sendJson(res, 200, {
          id: packageId,
          version: version.version,
          resources: [
            {
              name: "source-archive",
              type: "application/zip",
              checksum: files[0].blob.hashSha256,
            },
          ],
          metadata: {
            "@context": ["http://schema.org/"],
            "@type": "SoftwareSourceCode",
            name,
            version: version.version,
            description: metadata.description,
            keywords: metadata.keywords,
            codeRepository: metadata.repository_url,
            license: metadata.license,
            licenseURL: metadata.license_url,
            author,
            programmingLanguage: {
              "@type": "ComputerLanguage",
              name: "Swift",
              url: "https://swift.org",
            },
            repositoryURLs: repositoryUrls,
          },
        });
        return;
      }

      if (isRead && rest.length === 2 && rest[1] === "Package.swift") {
        if (!checkAccept(req, res, ACCEPT_SWIFT)) return;

        const versionValue = rest[0];
        const requestedSwift = typeof req.query["swift-version"] === "string"
          ? req.query["swift-version"].trim()
          : "";
        if (requestedSwift) requireSwiftVersion(requestedSwift);
        const swiftVersion = requestedSwift ? trimSwiftVersion(requestedSwift) : "";

        const version = ctx.store.getVersionByName(ctx.config.owner, "swift", packageId, versionValue);
        const metadata = version
          ? parseMetadata<SwiftMetadata>(version.metadataJson)
          : null;
        const manifest = metadata?.manifests?.[swiftVersion];

        if (!manifest) {
          const upstream = swiftUpstream(ctx);
          if (upstream) {
            const query = requestedSwift
              ? `?swift-version=${encodeURIComponent(requestedSwift)}`
              : "";
            const target = `${upstream.url}/${encodeURIComponent(scope)}/${encodeURIComponent(name)}/${encodeURIComponent(versionValue)}/Package.swift${query}`;
            const result = await fetchUpstreamBuffer(target, {
              headers: { accept: ACCEPT_SWIFT },
              timeoutMs: ctx.config.proxy.timeoutMs,
              maxBytes: 4 * 1024 * 1024,
              redirect: "manual",
            });

            if (result.status === 302 || result.status === 303) {
              sendHeaders(res, {
                location: `${registryBase}/${encodeURIComponent(scope)}/${encodeURIComponent(name)}/${encodeURIComponent(versionValue)}/Package.swift`,
              });
              res.status(303).end();
              return;
            }

            if (result.status === 200) {
              sendHeaders(res);
              const entry = await ctx.proxy.putBuffer(`swift:${target}`, target, {
                status: 200,
                contentType: "text/x-swift",
                headers: result.headers,
                body: result.body,
                kind: "metadata",
              });
              await serveCacheEntry(res, ctx, entry, {
                contentType: "text/x-swift",
                filename: swiftVersion ? `Package@swift-${swiftVersion}.swift` : "Package.swift",
              });
              return;
            }
          }

          if (!version) throw notFound("package not found");
          sendHeaders(res, {
            location: `${registryBase}/${encodeURIComponent(scope)}/${encodeURIComponent(name)}/${encodeURIComponent(versionValue)}/Package.swift`,
          });
          res.status(303).end();
          return;
        }

        if (!version) throw notFound("package not found");
        sendHeaders(res);
        serveManifest(
          res,
          manifest.content,
          swiftVersion ? `Package@swift-${swiftVersion}.swift` : "Package.swift",
          version.createdAt,
        );
        return;
      }

      throw notFound("not found");
    }),
  );

  return router;
}

function serveManifest(res: Response, content: string, filename: string, lastModified: Date): void {
  res.setHeader("Content-Type", "text/x-swift");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Last-Modified", lastModified.toUTCString());
  if (res.req.method.toUpperCase() === "HEAD") {
    res.status(200).end();
    return;
  }
  res.status(200).send(content);
}
