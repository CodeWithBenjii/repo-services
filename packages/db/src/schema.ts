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
  (table) => [uniqueIndex("packages_owner_type_lower_name").on(table.owner, table.type, table.lowerName)],
);

export const packageVersions = sqliteTable(
  "package_versions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    packageId: integer("package_id").notNull().references(() => packages.id, { onDelete: "cascade" }),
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
    versionId: integer("version_id").notNull().references(() => packageVersions.id, { onDelete: "cascade" }),
    blobId: integer("blob_id").notNull().references(() => packageBlobs.id),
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
    blobId: integer("blob_id").notNull().references(() => packageBlobs.id),
    size: integer("size").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("proxy_cache_expires").on(table.expiresAt), index("proxy_cache_blob").on(table.blobId)],
);

export const usageEvents = sqliteTable(
  "usage_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    timestamp: integer("timestamp", { mode: "timestamp_ms" }).notNull(),
    requestId: text("request_id").notNull(),
    eventType: text("event_type").notNull(),
    registry: text("registry").notNull(),
    packageId: integer("package_id"),
    versionId: integer("version_id"),
    fileId: integer("file_id"),
    packageName: text("package_name"),
    version: text("version"),
    origin: text("origin").notNull().default("unknown"),
    status: integer("status").notNull(),
    responseBytes: integer("response_bytes").notNull().default(0),
    bytesSent: integer("bytes_sent").notNull().default(0),
    durationMs: integer("duration_ms").notNull().default(0),
    clientFamily: text("client_family"),
    clientVersion: text("client_version"),
    upstreamId: text("upstream_id"),
    result: text("result").notNull(),
    completedDownload: integer("completed_download", { mode: "boolean" }).notNull().default(false),
    cacheResult: text("cache_result"),
    upstreamOutcome: text("upstream_outcome"),
    upstreamDurationMs: integer("upstream_duration_ms"),
  },
  (table) => [
    index("usage_events_time_id").on(table.timestamp, table.id),
    index("usage_events_registry_time").on(table.registry, table.timestamp),
    index("usage_events_type_time").on(table.eventType, table.timestamp),
    index("usage_events_package_time").on(table.packageId, table.timestamp),
    index("usage_events_package_name_time").on(table.packageName, table.timestamp),
    index("usage_events_upstream_time").on(table.upstreamId, table.timestamp),
    index("usage_events_downloads_time").on(table.completedDownload, table.timestamp),
  ],
);

export const auditEvents = sqliteTable(
  "audit_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    timestamp: integer("timestamp", { mode: "timestamp_ms" }).notNull(),
    requestId: text("request_id").notNull(),
    action: text("action").notNull(),
    registry: text("registry"),
    packageId: integer("package_id"),
    versionId: integer("version_id"),
    result: text("result").notNull(),
    authenticated: integer("authenticated", { mode: "boolean" }).notNull(),
    detail: text("detail"),
  },
  (table) => [
    index("audit_events_time_id").on(table.timestamp, table.id),
    index("audit_events_registry_time").on(table.registry, table.timestamp),
  ],
);

export const errorEvents = sqliteTable(
  "error_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    timestamp: integer("timestamp", { mode: "timestamp_ms" }).notNull(),
    requestId: text("request_id").notNull(),
    registry: text("registry"),
    operation: text("operation"),
    upstreamId: text("upstream_id"),
    status: integer("status").notNull(),
    errorCode: text("error_code"),
    message: text("message").notNull(),
  },
  (table) => [
    index("error_events_time_id").on(table.timestamp, table.id),
    index("error_events_registry_time").on(table.registry, table.timestamp),
    index("error_events_upstream_time").on(table.upstreamId, table.timestamp),
  ],
);

export const analyticsDaily = sqliteTable(
  "analytics_daily",
  {
    day: text("day").notNull(),
    registry: text("registry").notNull(),
    eventType: text("event_type").notNull(),
    origin: text("origin").notNull(),
    clientFamily: text("client_family").notNull(),
    upstreamId: text("upstream_id").notNull(),
    requests: integer("requests").notNull().default(0),
    downloads: integer("downloads").notNull().default(0),
    errors: integer("errors").notNull().default(0),
    aborted: integer("aborted").notNull().default(0),
    bytes: integer("bytes").notNull().default(0),
    durationMs: integer("duration_ms").notNull().default(0),
  },
  (table) => [
    uniqueIndex("analytics_daily_dimension").on(table.day, table.registry, table.eventType, table.origin, table.clientFamily, table.upstreamId),
    index("analytics_daily_day_registry").on(table.day, table.registry),
  ],
);

export type UsageEventRow = typeof usageEvents.$inferSelect;
export type NewUsageEvent = typeof usageEvents.$inferInsert;
export type AuditEventRow = typeof auditEvents.$inferSelect;
export type NewAuditEvent = typeof auditEvents.$inferInsert;
export type ErrorEventRow = typeof errorEvents.$inferSelect;
export type NewErrorEvent = typeof errorEvents.$inferInsert;
