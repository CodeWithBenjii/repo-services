import semver from "semver";

import { badRequest } from "./errors";

export function isValidSemver(value: string): boolean {
  return semver.valid(value) !== null;
}

export function requireSemver(value: string, label = "version"): string {
  const canonical = semver.valid(value);
  if (canonical === null) throw badRequest(`invalid ${label}: ${value}`);
  return canonical;
}

export function compareVersions(a: string, b: string): number {
  const left = semver.valid(a);
  const right = semver.valid(b);
  if (left && right) return semver.compare(left, right);
  if (left) return 1;
  if (right) return -1;
  return a.localeCompare(b);
}

export function isPrerelease(value: string): boolean {
  const parsed = semver.parse(value);
  return parsed !== null && parsed.prerelease.length > 0;
}

export function trimmedVersion(value: string): string {
  const parsed = semver.parse(value);
  if (parsed === null) return value;
  const base = `${parsed.major}.${parsed.minor}`;
  return parsed.patch === 0 ? base : `${base}.${parsed.patch}`;
}

export function sortVersions<T>(items: T[], version: (item: T) => string): T[] {
  return [...items].sort((a, b) => compareVersions(version(a), version(b)));
}
