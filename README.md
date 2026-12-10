# repo-services

Self-hosted package registry services, ported from Gitea's `routers/api/packages`
handlers to a Bun + Express monorepo.

Supported registries:

| Registry | Mount |
| - | - |
| npm | `/api/packages/:owner/npm` |
| Cargo | `/api/packages/:owner/cargo` |
| Helm | `/api/packages/:owner/helm` |
| Generic | `/api/packages/:owner/generic` |
| Go module proxy | `/api/packages/:owner/go` |
| RubyGems | `/api/packages/:owner/rubygems` |
| Swift Package Registry | `/api/packages/:owner/swift` |
| OCI / Docker container registry | `/v2` |

## Stack

- **Runtime**: Bun
- **HTTP**: Express 5
- **Database**: SQLite via Drizzle ORM (`drizzle-orm/bun-sqlite`)
- **Assets**: content-addressed storage on the local filesystem or S3

## Layout

```
apps/server            Express app, auth, routing, registry handlers
packages/core          Hashing, tar/zip readers, semver, errors, config
packages/db            Drizzle schema, migrations, package/blob repository
packages/storage       Content store backed by local filesystem or S3
packages/http          Express helpers shared by the registry handlers
packages/proxy         Pull-through fetch client and shared response cache
```

## Configuration

Copy `.env.example` to `.env`, or copy `env.json.example` to `env.json`, and set
at least `API_KEY`. The JSON file is loaded automatically when present; set
`ENV_JSON=/path/to/file.json` to use a different path. Explicit process
environment values take precedence over `env.json`.

| Variable | Default | Description |
| - | - | - |
| `PORT` | `3000` | HTTP port |
| `OWNER_NAME` | `admin` | The single registry owner used in API paths |
| `API_KEY` | – | Registry API key and management administrator token |
| `MANAGEMENT_READ_TOKEN` | – | Optional read-only management and metrics token |
| `REQUIRE_AUTH_FOR_READ` | `false` | Require the API key for read endpoints too |
| `DATA_DIR` | `./data` | Blob and upload storage |
| `DATABASE_PATH` | `./data/registry.db` | SQLite database file |
| `BASE_URL` | derived from request | Public URL used in generated metadata |
| `MAX_UPLOAD_BYTES` | `1073741824` | Upload size cap (1 GiB) |
| `STORAGE_DRIVER` | `fs` | Blob backend: `fs` or `s3` |
| `S3_BUCKET` | – | Required when `STORAGE_DRIVER=s3` |
| `S3_REGION` | `us-east-1` | S3 region |
| `S3_ENDPOINT` | AWS default | Custom endpoint for MinIO, R2, etc. |
| `S3_FORCE_PATH_STYLE` | `false` | Set `true` for MinIO and most self-hosted S3 |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | SDK default chain | Optional explicit credentials |
| `S3_SESSION_TOKEN` | – | Optional temporary credential token |

Registry authentication accepts the key as a Bearer token, as the password of
HTTP Basic auth, or as the raw `Authorization` value. The username of Basic auth
may be the owner name or the API key itself.

Management endpoints and `/metrics` intentionally accept only standard Bearer
authentication. `API_KEY` grants administrator access, including cache
mutations. `MANAGEMENT_READ_TOKEN` grants read-only access and cannot purge or
delete cache entries. Registry raw-Authorization and Basic compatibility do not
apply to the management plane.

Only `API_KEY` is required. Optional credentials are `UPSTREAM_NPM_TOKEN` for a
private npm registry, `UPSTREAM_CONTAINER_USERNAME`/`_PASSWORD` for a private
OCI registry, and `S3_ACCESS_KEY_ID`/`S3_SECRET_ACCESS_KEY` (plus
`S3_SESSION_TOKEN` for temporary credentials) when S3 is enabled. S3 credentials
may be omitted to use the AWS SDK default credential chain.

## Management and observability

The management API is mounted at `/api/manage/v1`; its OpenAPI document is
available at `/api/manage/v1/openapi.json`. `/healthz` and `/readyz` are public,
while `/metrics` requires management Bearer authentication.

```bash
# Read-only service status
curl -H "Authorization: Bearer $MANAGEMENT_READ_TOKEN" \
  http://localhost:3000/api/manage/v1/status

# Seven days of download analytics
curl -G -H "Authorization: Bearer $MANAGEMENT_READ_TOKEN" \
  --data-urlencode 'from=2026-12-04T00:00:00Z' \
  --data-urlencode 'to=2026-12-11T00:00:00Z' \
  http://localhost:3000/api/manage/v1/analytics/overview

# Prometheus metrics
curl -H "Authorization: Bearer $MANAGEMENT_READ_TOKEN" \
  http://localhost:3000/metrics

# Preview an expired-cache purge; dryRun defaults to true
curl -X POST -H "Authorization: Bearer $API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"expiredOnly":true}' \
  http://localhost:3000/api/manage/v1/cache/purge
```

Requests produce structured JSON Lines logs and SQLite-backed usage, audit, and
error events. Analytics count only successful, non-aborted GET artifact
responses as downloads. Prometheus labels are bounded and do not contain package
names, filenames, raw URLs, IP addresses, or user agents.

## Object storage

Set `STORAGE_DRIVER=s3` to keep blobs and proxy-cache objects in S3 instead of
under `DATA_DIR`. Upload staging and temporary files still use local disk under
`DATA_DIR/uploads` and `DATA_DIR/tmp`, so give the host enough temporary space
for the largest in-flight upload.

```bash
STORAGE_DRIVER=s3
S3_BUCKET=repo-services
S3_REGION=us-east-1
S3_ENDPOINT=http://localhost:9000
S3_FORCE_PATH_STYLE=true
S3_ACCESS_KEY_ID=minio
S3_SECRET_ACCESS_KEY=minio-secret
```

Blob keys use the existing content-addressed layout
`<prefix>blobs/sha256/<aa>/<rest>`. The bucket must exist before startup. The
server performs a `HeadBucket` check and logs a warning if it is unreachable;
individual operations then surface the underlying S3 error. Leaving
`S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` unset uses the AWS SDK default
credential chain (environment, shared config, instance role, and so on).

## Proxying and caching

Registries act as pull-through caches. Local packages always win; on a local
miss the request is fetched from the configured upstream, stored in the shared
blob store, and indexed in `proxy_cache` for later requests. Metadata uses a
short TTL, artifacts a longer one, and stale cache entries are served if the
upstream is unavailable.

| Variable | Default | Description |
| - | - | - |
| `PROXY_ENABLED` | `true` | Enable all upstream proxy lookups |
| `PROXY_TIMEOUT_MS` | `30000` | Upstream request deadline |
| `PROXY_METADATA_TTL_SECONDS` | `600` | TTL for packuments, indexes and tags |
| `PROXY_ARTIFACT_TTL_SECONDS` | `604800` | TTL for cached artifacts (7 days) |
| `PROXY_MAX_ENTRY_BYTES` | `1073741824` | Largest single cached object (1 GiB) |
| `PROXY_MAX_CACHE_BYTES` | `5368709120` | Total proxy cache budget (5 GiB) |
| `UPSTREAM_NPM` | `https://registry.npmjs.org` | npm registry; `UPSTREAM_NPM_TOKEN` is optional |
| `UPSTREAM_CARGO_INDEX` | `https://index.crates.io` | Cargo sparse index |
| `UPSTREAM_CARGO_DL` | `https://static.crates.io/crates` | Cargo crate download base |
| `UPSTREAM_CARGO_API` | `https://crates.io` | Cargo search and owners API |
| `UPSTREAM_GO` | `https://proxy.golang.org` | Go module proxy |
| `UPSTREAM_RUBYGEMS` | `https://rubygems.org` | RubyGems index and gems |
| `UPSTREAM_HELM` | – | Helm repository URL; set to enable |
| `UPSTREAM_SWIFT` | – | Swift package registry URL; set to enable |
| `UPSTREAM_CONTAINER` | `https://registry-1.docker.io` | OCI registry upstream |
| `UPSTREAM_CONTAINER_TOKEN_URL` | `https://auth.docker.io/token` | OCI token service |
| `UPSTREAM_CONTAINER_SERVICE` | `registry.docker.io` | OCI token service name |
| `UPSTREAM_CONTAINER_NAMESPACE` | `library` | Namespace for single-segment image names |
| `UPSTREAM_CONTAINER_USERNAME` / `_PASSWORD` | – | Optional OCI upstream credentials |

Set an individual upstream URL to an empty string to disable proxy lookups for
that registry while keeping the others enabled. Cached metadata is revalidated
after its TTL, cached artifacts are evicted oldest-first when the cache budget
is exceeded, and expired entries are purged periodically.

## Documentation

- [Registry API review](docs/registry-api-review.md) — protocol specifications, route inventory, and compatibility gaps.
- [Control-plane design](docs/control-plane-design.md) — management, metrics, logging, analytics, and MCP design.
- [Control-plane OpenAPI contract](openapi.json) — machine-readable management and observability API contract.

## Development

```bash
bun install
bun run db:generate   # after schema changes
bun run dev
```

Database migrations live in `packages/db/drizzle` and are applied on startup.

## Usage examples

```bash
# npm
npm publish --registry http://localhost:3000/api/packages/admin/npm

# cargo (~/.cargo/config.toml)
# [registries.repo-services]
# index = "sparse+http://localhost:3000/api/packages/admin/cargo/"
cargo publish --registry repo-services --token "$API_KEY"

# helm
helm repo add local http://localhost:3000/api/packages/admin/helm
helm push ./chart-0.1.0.tgz local --username admin --password "$API_KEY"

# generic
curl -u admin:$API_KEY --data-binary @file.tar.gz \
  http://localhost:3000/api/packages/admin/generic/tool/1.0.0/file.tar.gz

# docker
docker login localhost:3000 -u admin -p "$API_KEY"
docker tag app localhost:3000/admin/app:latest
docker push localhost:3000/admin/app:latest
```

## Differences from Gitea

- One owner and one API key; there are no users, organisations, scopes or quotas.
- Blobs use content-addressed filesystem or S3-compatible object storage.
- Cargo's index is served over the sparse HTTP protocol; no Git index repository
  is created.
- Container token auth returns the API key as the bearer token. Anonymous pulls
  receive the read-only token `anonymous` when `REQUIRE_AUTH_FOR_READ=false`.
- RubyGems yank expects an `application/x-www-form-urlencoded` body.
- Deleting a package removes its files and versions but leaves content-addressed
  blobs on disk for other packages to share.
