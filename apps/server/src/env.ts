import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export function loadJsonEnv(): void {
  const configured = process.env.ENV_JSON?.trim();
  const path = resolve(configured || "env.json");

  if (!existsSync(path)) {
    if (configured) throw new Error(`ENV_JSON file not found: ${path}`);
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse ${path}: ${message}`);
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${path} must contain a JSON object`);
  }

  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (process.env[key] !== undefined) continue;
    if (value === null || value === undefined) continue;
    process.env[key] = typeof value === "string" ? value : String(value);
  }
}
