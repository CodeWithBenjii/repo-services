# Registry API Review

The main architectural conclusion: keep the **registry protocol APIs** and the **management/observability API** separate. The registry side must follow eight different client protocols; the management side should get its own versioned OpenAPI specification.

## 1. Authoritative API specification pack

| Registry | Proper protocol sources | Implementation source |
|---|---|---|
| **npm** | [npm public registry API](https://github.com/npm/registry/blob/master/docs/REGISTRY-API.md), [packument format](https://github.com/npm/registry/blob/master/docs/responses/package-metadata.md), [npm API documentation](https://api-docs.npmjs.com/). This is a de-facto protocol, not one formal standard. | [`npm.ts`](https://github.com/CodeWithBenjii/repo-services/blob/main/apps/server/src/registries/npm.ts) |
| **Cargo** | [Sparse registry index](https://doc.rust-lang.org/cargo/reference/registry-index.html), [registry JSON schema](https://doc.rust-lang.org/cargo/reference/registry-index.html#json-schema), [Cargo Web API](https://doc.rust-lang.org/cargo/reference/registry-web-api.html) | [`cargo.ts`](https://github.com/CodeWithBenjii/repo-services/blob/main/apps/server/src/registries/cargo.ts) |
| **Helm** | [Helm chart repository protocol](https://helm.sh/docs/topics/chart_repository/), [chart format](https://helm.sh/docs/topics/charts/), [ChartMuseum API](https://chartmuseum.com/docs/) for upload/management extensions | [`helm.ts`](https://github.com/CodeWithBenjii/repo-services/blob/main/apps/server/src/registries/helm.ts) |
| **Generic** | [Gitea Generic Packages API](https://docs.gitea.com/usage/packages/generic/). There is no industry-standard “generic package” protocol. | [`generic.ts`](https://github.com/CodeWithBenjii/repo-services/blob/main/apps/server/src/registries/generic.ts) |
| **Go modules** | [GOPROXY protocol](https://go.dev/ref/mod#goproxy-protocol), [checksum database](https://go.dev/ref/mod#checksum-database) | [`goproxy.ts`](https://github.com/CodeWithBenjii/repo-services/blob/main/apps/server/src/registries/goproxy.ts) |
| **RubyGems** | [Compact Index API](https://guides.rubygems.org/rubygems-org-compact-index-api/), [RubyGems API](https://guides.rubygems.org/rubygems-org-api/), [gem specification](https://guides.rubygems.org/specification-reference/) | [`rubygems.ts`](https://github.com/CodeWithBenjii/repo-services/blob/main/apps/server/src/registries/rubygems.ts) |
| **Swift** | [Registry service specification](https://github.com/swiftlang/swift-package-manager/blob/main/Documentation/PackageRegistry/Registry.md), [official OpenAPI specification](https://github.com/swiftlang/swift-package-manager/blob/main/Documentation/PackageRegistry/registry.openapi.yaml), [SE-0321 publishing](https://github.com/swiftlang/swift-evolution/blob/main/proposals/0321-package-registry-publish.md) | [`swift.ts`](https://github.com/CodeWithBenjii/repo-services/blob/main/apps/server/src/registries/swift.ts) |
| **OCI/Docker** | [OCI Distribution Spec](https://github.com/opencontainers/distribution-spec/blob/main/spec.md), [OCI Image Spec](https://github.com/opencontainers/image-spec) | [`container.ts`](https://github.com/CodeWithBenjii/repo-services/blob/main/apps/server/src/registries/container.ts) |

For npm/Yarn/pnpm/Bun, they all fundamentally use the **npm registry protocol**. Separate Yarn or Bun HTTP APIs are not required; client-compatibility tests are.

## 2. Actual implemented API surface

Everything except OCI is mounted under `/api/packages/{owner}`.

### npm — `/npm`

- `GET /-/ping`
- `GET /-/whoami`
- `GET /-/v1/search?text=&from=&size=`
- `GET /-/package/{package}/dist-tags`
- `PUT|DELETE /-/package/{package}/dist-tags/{tag}`
- `GET /{package}` — full packument
- `GET /{package}/{version-or-tag}`
- `PUT /{package}` — publish or update deprecation metadata
- `GET /{package}/-/{filename}`
- `PUT /{package}/-rev/{revision}` — accepted as a no-op
- `DELETE /{package}/-rev/{revision}` — delete package
- `DELETE /{package}/-/{filename}/-rev/{revision}` — delete version

There are deliberately no npm user-registration, token-management, audit, signature-key, or granular-permission APIs.

### Cargo — `/cargo`

- `GET /config.json`
- `GET /1/{package}`, `/2/{package}`, `/3/{prefix}/{package}`, `/{first}/{second}/{package}`
- `GET /api/v1/crates?q=&page=&per_page=`
- `GET /api/v1/crates/{package}/owners`
- `GET /api/v1/crates/{package}/{version}/download`
- `PUT /api/v1/crates/new`
- `PUT /api/v1/crates/{package}/{version}/yank`
- `PUT /api/v1/crates/{package}/{version}/unyank`

### Helm — `/helm`

- `GET /index.yaml`
- `GET /{filename}` — chart or provenance file
- `POST /api/charts`
- `POST /api/prov`

The two upload routes are **ChartMuseum-compatible extensions**, not part of the basic Helm repository protocol. ChartMuseum also defines chart listing, inspection, existence checks, and deletion APIs.

### Generic — `/generic`

- `GET|HEAD|PUT /{package}/{version}/{filename}`
- `DELETE /{package}/{version}`
- `DELETE /{package}/{version}/{filename}`

### Go — `/go`

- `PUT /upload` — Gitea-specific publishing extension
- `GET /{module}/@v/list`
- `GET /{module}/@latest`
- `GET /{module}/@v/{version}.info`
- `GET /{module}/@v/{version}.mod`
- `GET /{module}/@v/{version}.zip`
- `GET /sumdb/sum.golang.org/supported` — deliberately returns `404`

### RubyGems — `/rubygems`

- `GET /specs.4.8.gz`
- `GET /latest_specs.4.8.gz`
- `GET /prerelease_specs.4.8.gz`
- `GET /quick/Marshal.4.8/{filename}`
- `GET /gems/{filename}`
- `GET /versions`
- `GET /info/{package}`
- `POST /api/v1/gems`
- `DELETE /api/v1/gems/yank` with form fields `gem_name` and `version`

### Swift — `/swift`

- `POST /` or `POST /login`
- `GET /identifiers?url=`
- `GET /{scope}/{name}`
- `GET /{scope}/{name}/{version}`
- `PUT /{scope}/{name}/{version}`
- `GET /{scope}/{name}/{version}.zip`
- `GET /{scope}/{name}/{version}/Package.swift?swift-version=`

### OCI/Docker — `/v2`

- `GET|HEAD /v2/`
- `GET /v2/token`
- `GET /v2/_catalog?n=&last=`
- `GET /v2/{owner}/{image}/tags/list?n=&last=`
- `POST /v2/{owner}/{image}/blobs/uploads/` — initiate, mount, or monolithic upload
- `GET|PATCH|PUT|DELETE /v2/{owner}/{image}/blobs/uploads/{upload-id}`
- `GET|HEAD|DELETE /v2/{owner}/{image}/blobs/{digest}`
- `GET|HEAD|PUT|DELETE /v2/{owner}/{image}/manifests/{reference}`

## 3. Specification gaps worth recording

These should go into a compatibility matrix rather than being discovered later through broken clients:

- ❌ **Cargo yank method mismatch:** the implementation uses `PUT .../yank`; the Cargo specification requires **`DELETE .../yank`**. Unyank correctly uses `PUT`.
- ⚠️ **RubyGems compact index is incomplete:** `/versions` and `/info/{gem}` exist, but `/names` is absent. The compact index defines all three endpoints.
- ⚠️ **RubyGems incremental behaviour:** the current implementation regenerates complete responses; it does not expose the compact index’s append/update, ETag, and Range semantics.
- ⚠️ **Swift digest mismatch:** the implementation emits `Digest: sha256={hex}`; the official OpenAPI document specifies `sha-256={base64}`.
- ⚠️ **Swift release metadata:** `publishedAt` is required by the official schema but is not currently returned. Search and publishing signatures are also absent.
- ⚠️ **OCI 1.1 content discovery:** there is no `GET /v2/{name}/referrers/{digest}` implementation.
- ⚠️ **Helm management:** upload exists, but ChartMuseum-style list/describe/delete operations do not.
- ✅ **The basic client paths are present** for all eight registries. Not every missing optional API needs implementing.

## 4. Initial management API proposal

Use a separate root such as **`/api/manage/v1`**, with its own generated OpenAPI document.

| Area | Proposed endpoints |
|---|---|
| Service | `GET /status`, `GET /registries` |
| Inventory | `GET /packages`, `GET /packages/{id}`, `GET /packages/{id}/versions`, `GET /packages/{id}/files` |
| Storage | `GET /storage/summary`, `GET /storage/blobs` |
| Proxy | `GET /proxy/upstreams`, `GET /proxy/cache/summary`, `GET /proxy/cache/entries` |
| Usage | `GET /analytics/summary`, `GET /analytics/downloads`, `GET /analytics/packages/{id}`, `GET /analytics/upstreams` |
| Investigation | `GET /events`, `GET /audit-events`, `GET /errors` |
| Later mutations | `POST /proxy/cache/purge`, `DELETE /proxy/cache/entries/{key}`, package/version deletion |

Use stable numeric package/version IDs in management URLs. Putting scoped npm names, Go module paths, and OCI repositories directly into path parameters creates pointless escaping bugs.

Operational endpoints:

- `GET /healthz` — existing liveness check; no dependency checks.
- `GET /readyz` — database reachable, migrations current, storage accessible.
- `GET /metrics` — Prometheus/OpenMetrics output.
- `GET /api/manage/v1/openapi.json` — management API schema.

The current single API key is effectively full administrator access. Before exposing management endpoints, introduce at least **read-only management** and **administrator** scopes. Metrics should be independently protected or restricted to the private network.

## 5. Metrics worth collecting

Expose bounded-label Prometheus metrics. **Never use package name, version, filename, repository, upstream URL, IP, or username as Prometheus labels**—that creates unbounded cardinality.

| Category | Suggested metrics |
|---|---|
| HTTP | `repo_services_http_requests_total{registry,method,route,status_class}`; request duration histogram; in-flight requests |
| Transfer | Request/response byte totals by `registry` and `operation`; aborted responses |
| Registry actions | `repo_services_registry_operations_total{registry,operation,result,origin}` |
| Cache | Fresh hits, stale hits, misses, entries, bytes, evictions, expired purges |
| Upstreams | Request total, duration, status class, timeouts, authentication refreshes by bounded `registry`/`upstream_id` |
| Inventory | Packages, versions, files, blobs, logical bytes and physical deduplicated bytes by registry |
| Uploads | Active uploads, completed uploads, rejected bytes, digest/validation failures |
| Security | Authentication failures by `registry` and bounded `reason` |
| Process | Build info, uptime, memory, CPU, and runtime metrics supported reliably by Bun |

Inventory gauges should be refreshed periodically rather than running multiple SQLite counts on every Prometheus scrape.

## 6. Logs and analytics

Use three distinct records rather than one giant noisy log stream.

### Request logs

JSON Lines to stdout, following Verdaccio’s useful pattern: configurable levels, JSON production output, field redaction, and external rotation rather than an internal logging subsystem. Verdaccio explicitly supports configurable outputs and does not provide built-in log rotation.

Useful fields:

```text
timestamp, request_id, trace_id, method, route_template,
registry, operation, status, duration_ms,
request_bytes, response_bytes, bytes_actually_sent,
package_id, version_id, file_id,
origin, cache_result, upstream_id, upstream_status,
client_family, client_version, error_code
```

Redact `Authorization`, cookies, API keys, upstream credentials, signed URLs, and sensitive query parameters.

### Audit events

Record successful and failed mutations:

- publish, upload, overwrite
- delete package/version/file
- yank/unyank
- dist-tag changes
- OCI manifest/tag deletion
- cache purge or administrative actions
- authentication and authorization failures

### Usage events

The current database can answer inventory questions but **cannot reconstruct downloads or historical usage**. Add an append-only event stream conceptually containing:

```text
timestamp, event_type, registry,
package/version/file identity,
origin: local | cache_fresh | cache_stale | upstream,
status, bytes, duration_ms,
client_family, client_version,
request_id, upstream_id
```

Then maintain daily rollups for fast dashboards. The [npm download-count API model](https://github.com/npm/registry/blob/master/docs/download-counts.md) is a reasonable reference for point totals and daily ranges.

### Download counting rules

This is where otherwise good analytics become fiction:

- Count successful **artifact responses**, not metadata requests.
- Do not count `HEAD`, `304`, failed authentication, or aborted transfers as completed downloads.
- Separate locally published packages from upstream content served through the proxy.
- Track Helm `.prov` downloads separately from chart downloads.
- For OCI, track `manifest_fetch` and `blob_download` separately. Blob requests are **not** equivalent to image pulls.
- Record raw counts first. “Unique users” based on IP or user agent should be an explicitly approximate secondary metric.

The most useful dashboards will be:

1. Local package downloads by day, registry, package, and version.
2. Proxy consumption by upstream and registry.
3. Fresh/stale/miss cache ratios and estimated upstream bandwidth avoided.
4. Upstream latency, error, timeout, and stale-fallback rates.
5. Storage growth, deduplication savings, cache pressure, and eviction activity.
6. Publish/delete/yank activity and validation failures.
7. Client distribution across npm, pnpm, Yarn, Bun, Cargo, Docker, Go, Bundler, and Swift.

## 7. MCP boundary

Verdaccio now has an official but **experimental** MCP server. It acts as an HTTP API adapter and includes package search/metadata, publishing, login, profile, and token tools.

For `repo-services`, use the adapter pattern but start **read-only**:

- `list_registries`
- `search_packages`
- `get_package`
- `list_package_versions`
- `get_service_status`
- `get_storage_summary`
- `get_proxy_health`
- `get_download_trends`
- `get_top_packages`
- `get_recent_failures`
- `get_audit_events`

The MCP server should call the management API with a scoped token and return structured, paginated JSON. It should not access SQLite directly. Publishing, deletion, credential creation, and cache purging should remain disabled until there are separate permissions and explicit confirmation semantics.

**Recommended implementation order when you choose to proceed:** protocol compatibility matrix → request/usage instrumentation → read-only management OpenAPI → Prometheus and structured logs → analytics rollups → read-only MCP. The dominating variable is correct local-versus-proxy attribution; without that, the dashboards will look precise while measuring the wrong thing.

## 8. Control-plane contract

The refined management and observability design is in [Control Plane Design](control-plane-design.md). Its machine-readable contract is maintained in the repository-root [`openapi.json`](../openapi.json).
