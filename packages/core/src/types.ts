export const PACKAGE_TYPES = {
  npm: "npm",
  cargo: "cargo",
  helm: "helm",
  generic: "generic",
  go: "go",
  rubygems: "rubygems",
  swift: "swift",
  container: "container",
} as const;

export type PackageType = (typeof PACKAGE_TYPES)[keyof typeof PACKAGE_TYPES];

export const PROPERTY_TYPE = {
  package: "package",
  version: "version",
  file: "file",
} as const;

export type PropertyType = (typeof PROPERTY_TYPE)[keyof typeof PROPERTY_TYPE];

export interface AuthState {
  authenticated: boolean;
  user: string;
}

export const EMPTY_FILE_KEY = "";
