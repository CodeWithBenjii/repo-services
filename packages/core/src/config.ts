import { resolve } from "node:path";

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
}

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

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const apiKey = env.API_KEY?.trim();
  if (!apiKey) throw new Error("API_KEY must be set");

  const owner = env.OWNER_NAME?.trim() || "admin";
  const dataDir = resolve(env.DATA_DIR?.trim() || "./data");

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
    maxUploadBytes: parsePositiveInt(env.MAX_UPLOAD_BYTES, 256 * 1024 * 1024, "MAX_UPLOAD_BYTES"),
  };
}
