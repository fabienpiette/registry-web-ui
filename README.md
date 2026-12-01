# Registry Web UI

A lightweight web UI to manage a self-hosted [Docker Registry](https://hub.docker.com/_/registry) (`registry:2` / `registry:3`), designed to be deployed as a Portainer stack.

- **Browse** repositories (filters by namespace and state, tag counts) and their tags, in a Docker Hub–like layout.
- **Image details**: digest, size, creation date, platforms (multi-arch images), entrypoint/command, ports, environment variables, labels, layer history.
- **Overview tab** built from the image's OCI labels (title, description, source, license…).
- **One-click copy** of `docker pull …` (by tag or by digest) and of digests.
- **Tag deletion** (single or bulk), with a warning when other tags point to the same image.
- Flags **tags sharing the same digest** (e.g. `1.37 = stable`).
- Registry authentication: **Basic** (htpasswd) and **Bearer/token**; UI protected by username/password; **read-only mode**.
- Automatic light/dark theme, responsive.
- A single dependency-free Go binary, a few-MB `scratch` image, non-root user.

## Architecture

```
browser ──► registry-web-ui (Go, :8080) ──► registry (:5000, V2 API)
            ├─ serves the UI (embedded HTML/CSS/JS)
            └─ /api/*: proxy to the registry (credentials stay server-side)
```

The backend talks to the registry: the browser never needs direct access to it, so there is no CORS issue and no exposed credentials.

## Quick start with Portainer (registry + UI)

1. **Stacks → Add stack**.
2. Choose **Repository** and enter this repository's URL with the Compose path `compose.standalone.yml`, or paste the content of [`compose.standalone.yml`](compose.standalone.yml) into **Web editor**.
3. In **Environment variables**, add:
   - `UI_PASSWORD`: the UI password (required);
   - `UI_USERNAME`: the login (`admin` by default);
   - `REGISTRY_PUBLIC_HOST`: your registry's public address, e.g. `registry.example.com`.
4. **Deploy the stack**, then open `http://<host>:8080`.

> The image `ghcr.io/fabienpiette/registry-web-ui` is published by GitHub Actions on every push to `main` and on `vX.Y.Z` tags (image tags `latest`, `X.Y.Z`, `X.Y`). To build the image yourself, replace `image:` with `build: .` in the stack (**Repository** mode).

## Existing registry

Add only the UI service and attach it to the registry's network:

```yaml
services:
  registry-ui:
    image: ghcr.io/fabienpiette/registry-web-ui:latest
    restart: unless-stopped
    ports: ["8080:8080"]
    environment:
      REGISTRY_URL: http://registry:5000        # registry container name on the shared network
      REGISTRY_PUBLIC_HOST: registry.example.com
      UI_USERNAME: admin
      UI_PASSWORD: change-me
    networks: [registry_default]

networks:
  registry_default:
    external: true                              # the registry stack's network (see Portainer > Networks)
```

To **delete** images, the registry must run with `REGISTRY_STORAGE_DELETE_ENABLED=true`; otherwise it answers `405 Method Not Allowed`, and the UI shows an explicit message.

### Build from Git in Portainer

[`docker-compose.yml`](docker-compose.yml) at the repository root is a stack where Portainer clones this repository and builds the image itself, with no image registry involved. It contains only the UI: the registry runs in another stack (service `registry`, with `REGISTRY_STORAGE_DELETE_ENABLED=true` and htpasswd auth), whose network must exist before you deploy.

1. **Stacks → Add stack → Repository**:
   - Repository URL: `https://github.com/fabienpiette/registry-web-ui` (or your fork);
   - Repository reference: `refs/heads/main`;
   - Compose path: `docker-compose.yml` (the default).
2. **Environment variables** (template: [`stack.env.example`](stack.env.example)):

   | Variable | Example | |
   |---|---|---|
   | `HOST_PORT` | `8080` | host port, reached by your reverse proxy |
   | `REGISTRY_NETWORK` | `registry_default` | external network of the registry stack |
   | `REGISTRY_UI_PUBLIC_HOST` | `registry.example.com` | shown in `docker pull` commands, **required** |
   | `REGISTRY_UI_REGISTRY_USERNAME` | `registry-ui` | dedicated registry htpasswd user, **required** |
   | `REGISTRY_UI_REGISTRY_PASSWORD` | | **required** |
   | `REGISTRY_UI_USERNAME` | | UI login, **required** |
   | `REGISTRY_UI_PASSWORD` | `openssl rand -base64 24` | **required** |
   | `REGISTRY_UI_READ_ONLY` | `false` | `true` disables every deletion |

   A required variable that is missing **or empty** makes the deployment fail (`${VAR:?…}`): nothing starts without authentication. Secrets stay in the stack environment; the repository holds no real value.
3. **Deploy the stack**. The `registry-web-ui` container should turn `healthy` within about 30 seconds (the `HEALTHCHECK` comes from the image).

**Updates:** use **Pull and redeploy** on the stack. Thanks to `pull_policy: build`, Portainer fetches `main` and **rebuilds** the image instead of looking for `registry-web-ui:latest` in a registry where it does not exist.

The stack tests (`tests/deploy.sh`) run in CI: `docker compose config` (including failure for each missing or empty required variable), a real build, and a real start against a throwaway `registry:2` with htpasswd and deletion enabled.

## Configuration

| Variable | Default | Description |
|---|---|---|
| `REGISTRY_URL` | `http://registry:5000` | Internal registry URL (as seen from the UI container). |
| `REGISTRY_USERNAME` / `REGISTRY_PASSWORD` | — | Registry credentials (htpasswd or token server). |
| `REGISTRY_INSECURE` | `false` | Accept a self-signed TLS certificate on the registry. |
| `REGISTRY_PUBLIC_HOST` | host of `REGISTRY_URL` | Host shown in `docker pull` commands. |
| `UI_USERNAME` / `UI_PASSWORD` | — | Protect the UI with HTTP Basic authentication. **Recommended.** |
| `READ_ONLY` | `false` | Disable every deletion. |
| `LISTEN_ADDR` | `:8080` | Listen address. |

Sensitive variables also accept a `_FILE` suffix for Docker secrets (e.g. `UI_PASSWORD_FILE=/run/secrets/ui_password`).

## Freeing disk space (garbage collection)

Deleting a tag only removes the manifest: layers stay on disk until a *garbage collect* runs. In Portainer, open the **console** of the `registry` container (or use `docker exec`):

```sh
registry garbage-collect --delete-untagged /etc/distribution/config.yml   # registry:3
registry garbage-collect --delete-untagged /etc/docker/registry/config.yml # registry:2
```

Add `--dry-run` to see what would be deleted. Preferably run it while nobody pushes images (if needed, temporarily switch the registry to read-only with `REGISTRY_STORAGE_MAINTENANCE_READONLY={"enabled":true}`).

Note: the registry API cannot delete a repository. A repository whose tags were all deleted stays listed (with 0 tags) until its folder is removed from the volume (`/var/lib/registry/docker/registry/v2/repositories/<name>`).

## Security

- Put the UI behind your reverse proxy (Traefik, Caddy, Nginx Proxy Manager…) over HTTPS, and always set `UI_USERNAME`/`UI_PASSWORD`.
- Repository names and references are validated server-side. Mutating requests require a UI-specific header (CSRF protection), and strict security headers (CSP, `X-Frame-Options`…) are sent.
- `READ_ONLY=true` lets you expose the UI for browsing only.

## Development

```sh
# A local registry with deletion enabled
docker run -d -p 5000:5000 -e REGISTRY_STORAGE_DELETE_ENABLED=true --name registry registry:3

# Run the UI
REGISTRY_URL=http://localhost:5000 go run .
# → http://localhost:8080

go test ./...
docker build -t registry-web-ui .

# Local registry seeded with sample images (multi-arch, OCI labels, empty repository…)
tests/dev-registry.sh up && REGISTRY_URL=http://127.0.0.1:15000 go run .
tests/dev-registry.sh down

# UI helper tests (Node ≥ 20, no dependency)
node --test tests/web/lib.test.mjs tests/web/contrast.test.mjs

# Stack tests (docker, curl, jq; ports 15000 and 15080, network registry_default)
tests/deploy.sh            # or: tests/deploy.sh config | build | e2e
```

The frontend (`web/`) is plain HTML/CSS/JS with no build step. It is embedded in the binary with `go:embed`.

### API

| Method | Route | Description |
|---|---|---|
| `GET` | `/api/info` | Public host, read-only mode, registry reachability |
| `GET` | `/api/repositories` | Repository list (pagination handled) |
| `GET` | `/api/tags?repo=` | Tags of a repository |
| `GET` | `/api/manifest?repo=&ref=` | Details of a tag or digest |
| `DELETE` | `/api/manifest?repo=&ref=` | Delete the manifest (by digest) |
| `GET` | `/healthz` | Health probe (no authentication) |

## License

[MIT](LICENSE)
