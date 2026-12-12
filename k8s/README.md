# Kubernetes configuration

The application connects to the PostgreSQL read/write Service at `{service}.{namespace}.svc.cluster.local:5432`. For integration tests, export `RAG_TEST_ADMIN_URL` with a role that has `CREATEDB`; the test creates and deletes a unique temporary database.

The local overlay exposes `https://rag.localhost` through the installed NGINX Ingress controller. Create the `rag-app-tls` TLS Secret in the `app` namespace with a certificate for `rag.localhost` before applying the overlay.

`k8s/base/configmap.yaml` contains only application-invariant values. The local overlay adds the PostgreSQL Service endpoint, `GEMINI_GENERATION_MODEL`, and `JIRA_BASE_URL` through `configmap-patch.yaml`; change those values in the overlay for a different environment. The committed `DATABASE_HOST` is the placeholder `service.namespace.svc.cluster.local`; set your real PostgreSQL Service host before you apply a release.

Ingest has two routes with different limits. The UI uses `POST /api/rag/ingest/stream`, which has no proxy time bound. `POST /api/rag/ingest` and MCP `ingest_document` answer in one response, so the Ingress read timeout (60 seconds) applies. On a free tier Gemini key, embedding is paced at about 90 new chunks per minute (`GEMINI_EMBED_TEXTS_PER_MINUTE`, default 100, with a tenth kept for chat), so over the Ingress those two routes finish a request that needs at most about 90 new embeddings. Chunks that are reused from storage do not count. A request the proxy cuts loses its embeddings, so retrying it spends the same quota again. For larger files use the stream route, or reach the Service directly with `kubectl port-forward`. The five `GEMINI_EMBED_*` ingest settings and their defaults are in `k8s/base/configmap.yaml`; keep `GEMINI_EMBED_TEXTS_PER_MINUTE` in line with your project's real quota for `gemini-embedding-2`.

Create `rag-app-secrets` in the deployment namespace before applying the overlay. It must contain `DATABASE_URL` and `GEMINI_API_KEY`; never commit their values. `DATABASE_URL` has the form `postgresql://user:encoded-password@postgresql-rw.pgsql.svc.cluster.local:5432/database`.

## Releases with commit tags

`npm run release:local` prepares a release of the committed code for your local cluster. Commit your changes first: it refuses a working tree with uncommitted or untracked files, so a tag always names exactly the code in the image. It also refuses when `DOCKER_HOST` is set or the active Docker context is not `colima` (set `RELEASE_DOCKER_CONTEXT` to use another one).

It builds `rag-app:<12 character commit SHA>` from `git archive HEAD`, labels it with `org.opencontainers.image.revision` (the full SHA, readable with `docker inspect`), and renders the overlay and the migration Job into `.release/<tag>/app.yaml` and `.release/<tag>/migrations.yaml`. The committed files under `k8s/` keep `rag-app:local`; only the rendered copies carry the SHA tag. The script never changes the cluster. It prints these steps for you to run, in order:

```sh
kubectl delete job rag-migrations -n app --ignore-not-found
kubectl apply -f .release/<tag>/migrations.yaml
kubectl wait --for=condition=complete job/rag-migrations -n app --timeout=300s
kubectl apply -f .release/<tag>/app.yaml
kubectl rollout status deployment/rag-app -n app --timeout=180s
```

If the wait hangs, read `kubectl logs job/rag-migrations -n app`. To roll back, apply an earlier `.release/<old tag>/app.yaml`; the script lists the existing folders, newest first. A rollback does not undo migrations. Old `.release/` folders and old `rag-app:<tag>` images stay until you remove them (`.release/` is ignored by git).

Colima runs the `docker` runtime with k3s, so an image built in the `colima` Docker context is already visible to the cluster and no load step is needed.
