# Container

Build from the repository root: `docker build -f docker/Dockerfile -t rag-app:local .`.
The final stage contains compiled application artifacts and production dependencies only.

Run with `DATABASE_URL` and `GEMINI_API_KEY`; apply migrations first with the same image using `node apps/api/dist/migrate.js`.

Smoke-check the independent liveness probe without requiring PostgreSQL:

```sh
docker run --rm -d --name rag-app-smoke -p 3001:3000 \
  -e DATABASE_URL='postgresql://invalid:invalid@127.0.0.1:1/invalid' \
  rag-app:local
curl -fsS http://localhost:3001/health
docker stop rag-app-smoke
```

To smoke-check the rendered UI, provide a reachable, migrated PostgreSQL URL. From a Docker container, do not use `localhost` for a database that runs on the host; use the reachable address such as `192.168.0.27`.

```sh
export SMOKE_DATABASE_URL='postgresql://user:encoded-password@192.168.0.27:5432/database'
docker run --rm -d --name rag-app-smoke -p 3001:3000 \
  -e DATABASE_URL="$SMOKE_DATABASE_URL" \
  -e GEMINI_API_KEY="$GEMINI_API_KEY" \
  rag-app:local
curl -fsS http://localhost:3001/ready
curl -fsS http://localhost:3001/ | grep -q '<div id="root">'
docker stop rag-app-smoke
```

## Continuous integration

`.github/workflows/ci.yml` runs on every pull request and every push to `main` (it needs the repository on GitHub). Two jobs run side by side:

- `verify` runs `npm ci` and `npm run verify` on Node 22.14.0, with a throwaway `pgvector/pgvector:pg16` service so the repository integration suite runs. In CI, a missing `RAG_TEST_ADMIN_URL` fails that suite instead of skipping it. `verify` runs the suite twice (`npm test`, then `test:coverage`), each on its own temporary database.
- `image` builds `docker/Dockerfile` with the revision label (nothing is pushed), starts the container with a database address that refuses at once, and calls `/health` once a second for up to 30 seconds. It then renders `kubectl kustomize k8s/overlays/local` and `k8s/migrations`.

Keep `node-version` in the workflow equal to the `FROM node:...-alpine` lines in the Dockerfile; a test checks it. Dependabot proposes weekly updates for the workflow's actions. To tag and prepare a release for your local cluster, see `k8s/README.md`.
