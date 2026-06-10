# garnet-panel-api

Control-plane API for the garnet panel. Fastify + Postgres (users, sessions,
namespace ownership, audit log) + the Kubernetes API (everything that runs).

Kubernetes is the source of truth for runtime state; Postgres only stores
what the cluster can't know. Per-namespace limits are enforced by the
ResourceQuota each tenant namespace is created with.

- `POST /api/auth/register|login|logout`, `GET /api/auth/me` — cookie
  sessions; the first registered user is admin.
- `GET|POST /api/namespaces` — tenant namespaces owned by the user.
- `GET|POST /api/namespaces/:ns/apps`, `DELETE .../apps/:name` — deploy
  from an image, or from a git repo + Dockerfile (BuildKit Job → local
  registry → rollout, then auto-deploy on push via branch polling).
- `GET .../apps/:name/logs`, `POST .../apps/:name/rebuild` — build logs
  and manual rebuild.

Deployed from `ghcr.io` by the GitHub Actions workflow; manifests live in
the `garnet-network` repo under `platform/`.

## Dev

```bash
npm install
docker run -d -p 5432:5432 -e POSTGRES_USER=panel -e POSTGRES_PASSWORD=panel -e POSTGRES_DB=panel postgres:17-alpine
kubectl proxy &           # exposes the cluster API on :8001 without auth
cp .env.example .env
npm run dev
```
