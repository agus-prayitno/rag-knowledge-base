#!/usr/bin/env bash
# Build rag-app:<12 character commit SHA> from the committed code, render the
# Kubernetes manifests with that tag into .release/<tag>/, and print the steps
# to apply them. It never changes the cluster. Written for bash 3.2 (macOS).
set -euo pipefail

fail() { echo "release:local: $*" >&2; exit 1; }

for tool in git docker kubectl; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is not installed or not on PATH."
done

root=$(git rev-parse --show-toplevel) || fail "this is not a git repository."
cd "$root"

[ -z "${DOCKER_HOST:-}" ] || fail "DOCKER_HOST is set, which overrides the Docker context. Unset it and try again."
[ -z "$(git status --porcelain)" ] || fail "the working tree has uncommitted or untracked files. Commit them first, so the tag names exactly the code in the image."

want_context=${RELEASE_DOCKER_CONTEXT:-colima}
have_context=$(docker context show)
[ "$have_context" = "$want_context" ] || fail "the Docker context is '$have_context', not '$want_context'. Run: docker context use $want_context"

tag=$(git rev-parse --short=12 HEAD)
revision=$(git rev-parse HEAD)
image="rag-app:$tag"

work=$(mktemp -d "${TMPDIR:-/tmp}/rag-release.XXXXXX")
stage=""
cleanup() {
  rm -rf "$work"
  if [ -n "$stage" ]; then rm -rf "$stage"; fi
}
trap cleanup EXIT

# Build from the committed files only, so ignored or stray local files never reach the image.
git archive HEAD | tar -x -C "$work"

namespace_of() { sed -n 's/^namespace:[[:space:]]*//p' "$1" | head -n 1 | tr -d '[:space:]'; }
namespace=$(namespace_of "$work/k8s/overlays/local/kustomization.yaml")
migration_namespace=$(namespace_of "$work/k8s/migrations/kustomization.yaml")
[ -n "$namespace" ] || fail "no namespace found in k8s/overlays/local/kustomization.yaml."
[ "$namespace" = "$migration_namespace" ] || fail "the overlay namespace '$namespace' differs from the migration namespace '$migration_namespace'."

echo "Building $image (revision $revision)"
docker build -f "$work/docker/Dockerfile" \
  --label "org.opencontainers.image.revision=$revision" \
  -t "$image" "$work"

mkdir -p .release
stage=$(mktemp -d ".release/.stage.XXXXXX")

render() { # <kustomize dir> <output file>
  kubectl kustomize "$1" | sed "s#image: rag-app:local#image: $image#" > "$2"
}
render "$work/k8s/overlays/local" "$stage/app.yaml"
render "$work/k8s/migrations" "$stage/migrations.yaml"

for file in app.yaml migrations.yaml; do
  grep -q "image: $image\$" "$stage/$file" || fail "$file does not use image: $image."
  if grep -q "rag-app:local\|placeholder" "$stage/$file"; then
    fail "$file still holds rag-app:local or a placeholder image."
  fi
done

rm -rf ".release/$tag"
mv "$stage" ".release/$tag"
stage=""

context=$(kubectl config current-context 2>/dev/null || echo unknown)
echo
echo "Prepared .release/$tag/app.yaml and .release/$tag/migrations.yaml"
echo "Nothing was applied. kubectl context: $context, namespace: $namespace"
echo
echo "Run these in order when you are ready:"
echo "  kubectl delete job rag-migrations -n $namespace --ignore-not-found"
echo "  kubectl apply -f .release/$tag/migrations.yaml"
echo "  kubectl wait --for=condition=complete job/rag-migrations -n $namespace --timeout=300s"
echo "  kubectl apply -f .release/$tag/app.yaml"
echo "  kubectl rollout status deployment/rag-app -n $namespace --timeout=180s"
echo
echo "If the migration wait hangs, read: kubectl logs job/rag-migrations -n $namespace"
echo
previous=$(ls -1t .release | grep -v "^$tag\$" | head -n 5 || true)
if [ -n "$previous" ]; then
  echo "To roll back, apply an earlier app.yaml (newest first):"
  echo "$previous" | while read -r old; do
    echo "  kubectl apply -f .release/$old/app.yaml"
  done
else
  echo "No earlier release folder in .release/ to roll back to."
fi
echo "A rollback does not undo migrations."
