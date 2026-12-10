import { resolve } from "node:path";

export interface NpmUpstream {
  url: string;
  token?: string;
}

export interface CargoUpstream {
  indexUrl: string;
  downloadUrl: string;
  apiUrl: string;
}

export interface ContainerUpstream {
  url: string;
  tokenUrl: string;
  service: string;
  username?: string;
  password?: string;
  namespace: string;
}

export interface S3StorageSettings {
  bucket: string;
  region: string;
  endpoint?: string;
  prefix: string;
  forcePathStyle: boolean;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
}

export interface StorageSettings {
  driver: "fs" | "s3";
  s3?: S3StorageSettings;
}

export interface ProxySettings {
  enabled: boolean;
  timeoutMs: number;
  metadataTtlMs: number;
  artifactTtlMs: number;
  maxEntryBytes: number;
  maxCacheBytes: number;
  npm?: NpmUpstream;
  cargo?: CargoUpstream;
  goproxy?: { url: string };
  rubygems?: { url: string };
  helm?: { url: string };
  swift?: { url: string };
  container?: ContainerUpstream;
}

export interface AppConfig {
  port: number;
  owner: string;
  ownerLower: string;
  apiKey: string;
  requireAuthForRead: boolean;
  dataDir: string;
  databasePath: string;
  uploadsDir: string;
  tempDir: string;
  baseUrl?: string;
  maxUploadBytes: number;
  storage: StorageSettings;
  proxy: ProxySettings;
}

const GIB = 1024 * 1024 * 1024;

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

function parsePositiveInt(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value === "") return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

function upstreamUrl(value: string | undefined, fallback: string): string | undefined {
  const raw = value === undefined ? fallback : value.trim();
  return raw === "" ? undefined : raw.replace(/\/+$/, "");
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const apiKey = env.API_KEY?.trim();
  if (!apiKey) throw new Error("API_KEY must be set");

  const owner = env.OWNER_NAME?.trim() || "admin";
  const dataDir = resolve(env.DATA_DIR?.trim() || "./data");

  const storageDriver = (env.STORAGE_DRIVER?.trim().toLowerCase() || "fs") as "fs" | "s3";
  if (storageDriver !== "fs" && storageDriver !== "s3") {
    throw new Error("STORAGE_DRIVER must be 'fs' or 's3'");
  }

  const s3Bucket = env.S3_BUCKET?.trim();
  if (storageDriver === "s3" && !s3Bucket) {
    throw new Error("S3_BUCKET must be set when STORAGE_DRIVER=s3");
  }

  const s3Prefix = (env.S3_PREFIX?.trim() || "").replace(/^\/+|\/+$/g, "");
  const storage: StorageSettings = {
    driver: storageDriver,
    s3:
      storageDriver === "s3"
        ? {
            bucket: s3Bucket!,
            region: env.S3_REGION?.trim() || "us-east-1",
            endpoint: env.S3_ENDPOINT?.trim() || undefined,
            prefix: s3Prefix ? `${s3Prefix}/` : "",
            forcePathStyle: parseBoolean(env.S3_FORCE_PATH_STYLE, false),
            accessKeyId: env.S3_ACCESS_KEY_ID?.trim() || undefined,
            secretAccessKey: env.S3_SECRET_ACCESS_KEY || undefined,
            sessionToken: env.S3_SESSION_TOKEN || undefined,
          }
        : undefined,
  };

  const proxyEnabled = parseBoolean(env.PROXY_ENABLED, true);
  const proxy = {
    enabled: proxyEnabled,
    timeoutMs: parsePositiveInt(env.PROXY_TIMEOUT_MS, 30_000, "PROXY_TIMEOUT_MS"),
    metadataTtlMs:
      parsePositiveInt(env.PROXY_METADATA_TTL_SECONDS, 600, "PROXY_METADATA_TTL_SECONDS") * 1000,
    artifactTtlMs:
      parsePositiveInt(env.PROXY_ARTIFACT_TTL_SECONDS, 604_800, "PROXY_ARTIFACT_TTL_SECONDS") * 1000,
    maxEntryBytes: parsePositiveInt(
      env.PROXY_MAX_ENTRY_BYTES,
      1 * GIB,
      "PROXY_MAX_ENTRY_BYTES",
    ),
    maxCacheBytes: parsePositiveInt(
      env.PROXY_MAX_CACHE_BYTES,
      5 * GIB,
      "PROXY_MAX_CACHE_BYTES",
    ),
  };

  const npmUrl = upstreamUrl(env.UPSTREAM_NPM, "https://registry.npmjs.org");
  const cargoIndex = upstreamUrl(env.UPSTREAM_CARGO_INDEX, "https://index.crates.io");
  const cargoDownload = upstreamUrl(env.UPSTREAM_CARGO_DL, "https://static.crates.io/crates");
  const cargoApi = upstreamUrl(env.UPSTREAM_CARGO_API, "https://crates.io");
  const goproxyUrl = upstreamUrl(env.UPSTREAM_GO, "https://proxy.golang.org");
  const rubygemsUrl = upstreamUrl(env.UPSTREAM_RUBYGEMS, "https://rubygems.org");
  const helmUrl = upstreamUrl(env.UPSTREAM_HELM, "");
  const swiftUrl = upstreamUrl(env.UPSTREAM_SWIFT, "");
  const containerUrl = upstreamUrl(env.UPSTREAM_CONTAINER, "https://registry-1.docker.io");
  const containerTokenUrl = upstreamUrl(env.UPSTREAM_CONTAINER_TOKEN_URL, "https://auth.docker.io/token");

  return {
    port: parsePositiveInt(env.PORT, 3000, "PORT"),
    owner,
    ownerLower: owner.toLowerCase(),
    apiKey,
    requireAuthForRead: parseBoolean(env.REQUIRE_AUTH_FOR_READ, false),
    dataDir,
    databasePath: resolve(env.DATABASE_PATH?.trim() || `${dataDir}/registry.db`),
    uploadsDir: resolve(dataDir, "uploads"),
    tempDir: resolve(dataDir, "tmp"),
    baseUrl: env.BASE_URL?.trim() || undefined,
    maxUploadBytes: parsePositiveInt(env.MAX_UPLOAD_BYTES, 1 * GIB, "MAX_UPLOAD_BYTES"),
    storage,
    proxy: {
      ...proxy,
      npm: npmUrl ? { url: npmUrl, token: env.UPSTREAM_NPM_TOKEN?.trim() || undefined } : undefined,
      cargo:
        cargoIndex && cargoDownload && cargoApi
          ? { indexUrl: cargoIndex, downloadUrl: cargoDownload, apiUrl: cargoApi }
          : undefined,
      goproxy: goproxyUrl ? { url: goproxyUrl } : undefined,
      rubygems: rubygemsUrl ? { url: rubygemsUrl } : undefined,
      helm: helmUrl ? { url: helmUrl } : undefined,
      swift: swiftUrl ? { url: swiftUrl } : undefined,
      container:
        containerUrl && containerTokenUrl
          ? {
              url: containerUrl,
              tokenUrl: containerTokenUrl,
              service: env.UPSTREAM_CONTAINER_SERVICE?.trim() || "registry.docker.io",
              username: env.UPSTREAM_CONTAINER_USERNAME?.trim() || undefined,
              password: env.UPSTREAM_CONTAINER_PASSWORD || undefined,
              namespace: env.UPSTREAM_CONTAINER_NAMESPACE?.trim() || "library",
            }
          : undefined,
    },
  };
}
