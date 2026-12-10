# Registry Control Plane Design

**Status: proposed. These control-plane endpoints and instrumentation are not implemented yet.**

The machine-readable API contract is maintained in the repository-root [`openapi.json`](../openapi.json).

The registry-facing endpoints remain protocol-compatible. Everything operational goes behind a new, unified **Registry Control Plane**.

## Architecture

```text
npm / Cargo / Helm / Go / RubyGems / Swift / OCI clients
                         │
                         ▼
                Existing registry routes
                         │
          ┌──────────────┼──────────────┐
          ▼              ▼              ▼
    JSON request     Usage events    Prometheus
       logs          + audit log       metrics
                         │              │
                         ▼              │
                 SQLite + rollups       │
                         │              │
                         ▼              ▼
               Management API     Alerting/Grafana
                         │
                         ▼
                   Read-only MCP
```

No Kafka, ClickHouse, Elasticsearch, or embedded dashboard. **SQLite events plus periodic aggregates are sufficient until measured volume says otherwise.**

## 1. Management API

Base path:

```text
/api/manage/v1
```

Machine-readable contract:

```text
GET /api/manage/v1/openapi.json
```

Use cursor pagination, RFC 3339 UTC timestamps, byte counts as integers, and stable database IDs for package resources. That avoids trying to fit scoped npm packages, Go module paths, and OCI repositories into URL path segments.

### Service and inventory

```http
GET /api/manage/v1/status
GET /api/manage/v1/registries

GET /api/manage/v1/packages
    ?registry=npm
    &q=search
    &origin=local
    &limit=50
    &cursor=...

GET /api/manage/v1/packages/{packageId}
GET /api/manage/v1/packages/{packageId}/versions
GET /api/manage/v1/packages/{packageId}/files
```

`/status` returns service version, commit, start time, owner, enabled registries, database status, storage status, and sanitized proxy configuration. No credentials or upstream passwords.

`/registries` describes capabilities rather than exposing implementation details:

```json
{
  "data": [
    {
      "id": "npm",
      "basePath": "/api/packages/admin/npm",
      "capabilities": ["read", "publish", "delete", "dist-tags", "proxy"],
      "packageCount": 42
    }
  ]
}
```

### Storage and proxy management

```http
GET    /api/manage/v1/storage/summary
GET    /api/manage/v1/upstreams
GET    /api/manage/v1/cache/summary
GET    /api/manage/v1/cache/entries?registry=npm&limit=50&cursor=...

POST   /api/manage/v1/cache/purge
DELETE /api/manage/v1/cache/entries/{entryId}
```

The two mutations require administrator scope. `cache/purge` accepts bounded filters:

```json
{
  "registry": "npm",
  "upstreamId": "npmjs",
  "expiredOnly": true,
  "dryRun": true
}
```

`dryRun` defaults to `true`.

### Analytics

```http
GET /api/manage/v1/analytics/overview
    ?from=2026-12-01T00:00:00Z
    &to=2026-12-11T00:00:00Z
    &registry=npm

GET /api/manage/v1/analytics/timeseries
    ?metric=downloads
    &interval=day
    &from=...
    &to=...
    &registry=npm
    &packageId=123

GET /api/manage/v1/analytics/top-packages
    ?metric=downloads
    &origin=local
    &limit=20

GET /api/manage/v1/analytics/upstreams
GET /api/manage/v1/analytics/clients
GET /api/manage/v1/packages/{packageId}/activity
```

Supported overview measures:

- local and proxy downloads
- bytes served
- completed and aborted transfers
- publish/delete/yank activity
- cache fresh/stale/miss totals
- upstream errors and timeouts
- package/version/storage counts
- physical versus logical storage consumption

### Events

```http
GET /api/manage/v1/events
    ?kind=artifact.download
    &registry=oci
    &result=error
    &limit=100
    &cursor=...

GET /api/manage/v1/audit-events?limit=100&cursor=...
GET /api/manage/v1/errors?limit=100&cursor=...
```

These expose structured operational events, not raw application logs. Raw logs remain in the logging system.

### Authentication

Keep registry compatibility authentication untouched. Management uses standard Bearer authentication only:

- **Existing `API_KEY`:** administrator access.
- **New read-only management token:** inventory, analytics, events, and MCP.
- **Metrics:** private network or a separate metrics token.

List responses use one convention:

```json
{
  "data": [],
  "page": {
    "nextCursor": null
  }
}
```

Errors use `application/problem+json` with a stable machine-readable `code` and the current `requestId`.

## 2. Usage event model

Analytics should be emitted from request instrumentation, not reconstructed by parsing logs.

Each request is classified once into an operation such as:

```text
metadata.fetch
artifact.download
package.publish
package.delete
version.yank
version.unyank
tag.update
blob.upload
manifest.fetch
auth.verify
```

A completed request produces:

```json
{
  "timestamp": "2026-12-11T10:00:00.000Z",
  "requestId": "req_01...",
  "eventType": "artifact.download",
  "registry": "npm",
  "packageId": 123,
  "versionId": 456,
  "fileId": 789,
  "packageName": "@scope/example",
  "version": "1.2.3",
  "origin": "cache_fresh",
  "status": 200,
  "responseBytes": 182736,
  "bytesSent": 182736,
  "durationMs": 48,
  "clientFamily": "pnpm",
  "clientVersion": "10.x",
  "upstreamId": "npmjs",
  "result": "success"
}
```

`origin` is deliberately explicit:

```text
local
cache_fresh
cache_stale
upstream_live
unknown
```

That separates consumption of **your packages** from traffic passing through the proxy.

### Recording rules

- Record on response completion or connection close, not route entry.
- `HEAD`, `304`, authentication failures, and metadata requests are not downloads.
- Aborted transfers get `result=aborted` and actual `bytesSent`.
- A cache miss followed by an upstream fetch is one client event plus one upstream operation.
- OCI manifest fetches and blob downloads remain separate.
- Helm provenance downloads are not chart downloads.
- Raw events have bounded retention; daily aggregates remain long-term.
- Analytics writes must never fail a registry request. Dropped-event metrics make instrumentation loss visible.

## 3. Prometheus metrics

Use `repo_services_` as the namespace.

### HTTP and operations

```text
repo_services_build_info{version,commit}
repo_services_http_requests_total{registry,method,route,status_class}
repo_services_http_request_duration_seconds{registry,method,route}
repo_services_http_requests_in_flight{registry}
repo_services_http_response_bytes_total{registry,operation,origin}
repo_services_registry_operations_total{registry,operation,result}
repo_services_registry_aborted_responses_total{registry,operation}
```

`route` must be the Express route template, never the raw URL.

### Proxy and upstreams

```text
repo_services_proxy_cache_lookups_total{registry,kind,result}
repo_services_proxy_cache_entries{registry,kind}
repo_services_proxy_cache_bytes{registry,kind}
repo_services_proxy_cache_evictions_total{reason}
repo_services_proxy_cache_purges_total{reason}

repo_services_proxy_upstream_requests_total{registry,upstream,result}
repo_services_proxy_upstream_duration_seconds{registry,upstream}
repo_services_proxy_upstream_timeouts_total{registry,upstream}
repo_services_proxy_stale_responses_total{registry,upstream}
```

### Storage and security

```text
repo_services_storage_packages{registry}
repo_services_storage_versions{registry}
repo_services_storage_blobs
repo_services_storage_logical_bytes{registry}
repo_services_storage_physical_bytes
repo_services_storage_deduplicated_bytes
repo_services_storage_free_bytes

repo_services_auth_failures_total{registry,reason}
repo_services_uploads_in_flight{registry}
repo_services_upload_failures_total{registry,reason}
repo_services_analytics_events_dropped_total{reason}
```

Package names, versions, filenames, IPs, raw URLs, and user agents belong in events—not Prometheus labels.

Initial alerts:

- readiness failing for two minutes
- disk free below 15%
- elevated 5xx rate
- upstream timeout/error ratio sustained for 15 minutes
- stale-cache responses increasing while upstream health deteriorates
- dropped analytics events above zero

## 4. Structured logging

JSON Lines to stdout, with rotation and shipping handled externally.

```json
{
  "ts": "2026-12-11T10:00:00.000Z",
  "level": "info",
  "msg": "request completed",
  "requestId": "req_01...",
  "registry": "npm",
  "operation": "artifact.download",
  "route": "/api/packages/:owner/npm/:package/-/:filename",
  "status": 200,
  "durationMs": 48,
  "origin": "cache_fresh",
  "bytesSent": 182736,
  "client": "pnpm/10",
  "packageId": 123,
  "versionId": 456
}
```

Every error log should include a stable `errorCode`, stack trace where appropriate, and the same `requestId` used by the usage event.

Never log:

- `Authorization` or cookies
- API keys or upstream passwords
- npm/OCI bearer tokens
- signed query strings
- publish request bodies

Metadata requests can be sampled at `info`; errors and mutations are always logged. Analytics must continue working if log shipping is down.

## 5. MCP design

Build MCP as a **separate, thin client of the management API**, using stdio initially. No direct SQLite access and no duplicated registry business logic.

Read-only tools:

```text
get_registry_status
list_registries
search_packages
get_package
list_package_versions
get_package_activity
get_download_overview
get_top_packages
get_upstream_health
get_storage_summary
list_recent_errors
list_audit_events
```

Tool conventions:

- Zod/JSON Schema inputs
- structured JSON output, not preformatted Markdown
- default analytics window of seven days
- bounded time ranges and page sizes
- the read-only management token
- no tokens, passwords, or secrets in responses

I would **not** initially provide `publish_package`, `delete_package`, `create_token`, or login tools. Cache purging can be added later as an administrator-only tool with `dryRun=true` by default.

## 6. Implementation order

1. **Route/operation classification and request instrumentation**
2. **Usage events, audit events, and structured logs**
3. **`/metrics`, `/readyz`, and Prometheus alerts**
4. **Read-only management API with OpenAPI**
5. **Daily analytics aggregates**
6. **Read-only MCP server**
7. **Administrative mutations only when there is a real operational need**

The critical piece is step one. A clean operation classifier and reliable `origin` attribution make every API, metric, dashboard, and MCP tool downstream straightforward.
