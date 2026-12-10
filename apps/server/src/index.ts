import { loadConfig } from "@repo-services/core";
import { createDb, PackageStore, runMigrations } from "@repo-services/db";
import { ProxyCache } from "@repo-services/proxy";
import { ContentStore } from "@repo-services/storage";

import { createApp } from "./app";
import { loadJsonEnv } from "./env";

loadJsonEnv();

const config = loadConfig();

const db = createDb(config.databasePath);
runMigrations(db);

const content = new ContentStore(config.dataDir, config.storage);
await content.init();

const store = new PackageStore(db, content);
const proxy = new ProxyCache(db, store, {
  metadataTtlMs: config.proxy.metadataTtlMs,
  artifactTtlMs: config.proxy.artifactTtlMs,
  maxEntryBytes: config.proxy.maxEntryBytes,
  maxCacheBytes: config.proxy.maxCacheBytes,
  tempDir: config.tempDir,
});
const app = createApp({ config, db, store, content, proxy });

const server = app.listen(config.port, () => {
  console.log(`repo-services listening on http://localhost:${config.port}`);
  console.log(`owner: ${config.owner}, data: ${config.dataDir}`);
});

const cleanup = setInterval(() => {
  void content.cleanupUploads(24 * 60 * 60 * 1000).catch((error) => console.error(error));
  void proxy.purgeExpired().catch((error) => console.error(error));
}, 10 * 60 * 1000);
cleanup.unref();

const shutdown = () => {
  server.close(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
