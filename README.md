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
- **HTTP**: Express 4
- **Database**: SQLite via Drizzle ORM (`drizzle-orm/bun-sqlite`)
- **Assets**: local filesystem content-addressed store under `DATA_DIR`

## Layout

```
apps/server            Express app, auth, routing, registry handlers
packages/core          Hashing, tar/zip readers, semver, errors, config
packages/db            Drizzle schema, migrations, package/blob repository
packages/storage       Local filesystem content store
packages/http          Express helpers shared by the registry handlers
```

## Configuration

Copy `.env.example` to `.env` and set at least `API_KEY`.

| Variable | Default | Description |
| - | - | - |
| `PORT` | `3000` | HTTP port |
| `OWNER_NAME` | `admin` | The single registry owner used in API paths |
| `API_KEY` | – | The single API key accepted for authentication |
| `REQUIRE_AUTH_FOR_READ` | `false` | Require the API key for read endpoints too |
| `DATA_DIR` | `./data` | Blob and upload storage |
| `DATABASE_PATH` | `./data/registry.db` | SQLite database file |
| `BASE_URL` | derived from request | Public URL used in generated metadata |
| `MAX_UPLOAD_BYTES` | `268435456` | Upload size cap (256 MiB) |

Authentication accepts the key as a Bearer token, as the password of HTTP Basic
auth, or as the raw `Authorization` value. The username of Basic auth may be
the owner name or the API key itself.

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
- Blobs are stored on the local filesystem only.
- Cargo's index is served over the sparse HTTP protocol; no Git index repository
  is created.
- Container token auth returns the API key as the bearer token. Anonymous pulls
  receive the read-only token `anonymous` when `REQUIRE_AUTH_FOR_READ=false`.
- RubyGems yank expects an `application/x-www-form-urlencoded` body.
- Deleting a package removes its files and versions but leaves content-addressed
  blobs on disk for other packages to share.
