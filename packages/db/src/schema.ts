import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const packages = sqliteTable(
  "packages",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    owner: text("owner").notNull(),
    type: text("type").notNull(),
    name: text("name").notNull(),
    lowerName: text("lower_name").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    uniqueIndex("packages_owner_type_lower_name").on(table.owner, table.type, table.lowerName),
  ],
);

export const packageVersions = sqliteTable(
  "package_versions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    packageId: integer("package_id")
      .notNull()
      .references(() => packages.id, { onDelete: "cascade" }),
    version: text("version").notNull(),
    lowerVersion: text("lower_version").notNull(),
    metadataJson: text("metadata_json").notNull().default("null"),
    isInternal: integer("is_internal", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    uniqueIndex("package_versions_package_lower_version").on(table.packageId, table.lowerVersion),
    index("package_versions_package").on(table.packageId),
  ],
);

export const packageBlobs = sqliteTable(
  "package_blobs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    size: integer("size").notNull(),
    hashSha256: text("hash_sha256").notNull(),
    hashSha512: text("hash_sha512").notNull(),
    hashSha1: text("hash_sha1").notNull(),
    hashMd5: text("hash_md5").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [uniqueIndex("package_blobs_hash_sha256").on(table.hashSha256)],
);

export const packageFiles = sqliteTable(
  "package_files",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    versionId: integer("version_id")
      .notNull()
      .references(() => packageVersions.id, { onDelete: "cascade" }),
    blobId: integer("blob_id")
      .notNull()
      .references(() => packageBlobs.id),
    name: text("name").notNull(),
    lowerName: text("lower_name").notNull(),
    isLead: integer("is_lead", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    uniqueIndex("package_files_version_lower_name").on(table.versionId, table.lowerName),
    index("package_files_blob").on(table.blobId),
    index("package_files_lower_name").on(table.lowerName),
  ],
);

export type PropertyScope = "package" | "version" | "file";

export const packageProperties = sqliteTable(
  "package_properties",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    scope: text("scope").notNull(),
    refId: integer("ref_id").notNull(),
    name: text("name").notNull(),
    value: text("value").notNull(),
  },
  (table) => [index("package_properties_scope_ref_name").on(table.scope, table.refId, table.name)],
);

export const proxyCache = sqliteTable(
  "proxy_cache",
  {
    key: text("key").primaryKey(),
    url: text("url").notNull(),
    status: integer("status").notNull(),
    contentType: text("content_type"),
    headersJson: text("headers_json").notNull().default("{}"),
    blobId: integer("blob_id")
      .notNull()
      .references(() => packageBlobs.id),
    size: integer("size").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("proxy_cache_expires").on(table.expiresAt),
    index("proxy_cache_blob").on(table.blobId),
  ],
);
