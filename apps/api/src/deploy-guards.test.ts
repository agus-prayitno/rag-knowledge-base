import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const field = (text: string, name: string) => text.match(new RegExp(`^\\s*${name}:\\s*(\\S+)`, 'm'))?.[1];

describe('Kustomize image settings', () => {
  const overlay = read('k8s/overlays/local/kustomization.yaml');
  const migrations = read('k8s/migrations/kustomization.yaml');

  it('names the same image and tag in the overlay and the migration Job', () => {
    for (const name of ['newName', 'newTag']) {
      expect(field(overlay, name), `${name} in the overlay`).toBeDefined();
      expect(field(migrations, name), `${name} in the migration Job`).toBe(field(overlay, name));
    }
  });

  it('uses the same namespace in both', () => {
    expect(field(migrations, 'namespace')).toBe(field(overlay, 'namespace'));
  });

  it('never pulls the app image, so a missing local image fails at once', () => {
    expect(overlay).toContain('deployment-patch.yaml');
    expect(field(read('k8s/overlays/local/deployment-patch.yaml'), 'imagePullPolicy')).toBe('Never');
  });
});

describe('CI workflow', () => {
  const workflow = read('.github/workflows/ci.yml');
  const froms = [...read('docker/Dockerfile').matchAll(/^FROM node:(\S+?)-alpine\b/gm)].map((match) => match[1]);

  it('uses the Node version of every Dockerfile stage', () => {
    expect(froms.length).toBe(3);
    expect(new Set(froms).size).toBe(1);
    expect(field(workflow, 'node-version')).toBe(froms[0]);
  });

  it('sets the database test URL and read only repository access', () => {
    expect(workflow).toMatch(/RAG_TEST_ADMIN_URL:\s*postgresql:\/\//);
    expect(workflow).toMatch(/permissions:\s*\n\s+contents: read/);
  });

  it('runs on pull requests and on pushes to main, and cancels older pull request runs only', () => {
    expect(workflow).toMatch(/on:\s*\n\s+pull_request:\s*\n\s+push:\s*\n\s+branches: \[main\]/);
    expect(workflow).toMatch(/cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/);
  });

  it('builds the image with a revision label, never pushes it, and always removes the test container', () => {
    expect(workflow).toMatch(/push: false/);
    expect(workflow).toMatch(/labels: org\.opencontainers\.image\.revision=\$\{\{ github\.sha \}\}/);
    expect(workflow).toMatch(/if: always\(\)\s*\n\s+run: docker rm -f rag-ci/);
  });

  it('starts the container with a database address that refuses at once', () => {
    expect(workflow).toContain('DATABASE_URL=postgresql://ci:ci@127.0.0.1:1/ci');
    expect(workflow).toContain('DATABASE_SSL=false');
  });

  it('tests against the PostgreSQL major version the cluster runs', () => {
    expect(workflow).toContain('image: pgvector/pgvector:pg18');
  });

  it('renders both Kubernetes targets', () => {
    expect(workflow).toContain('kubectl kustomize k8s/overlays/local');
    expect(workflow).toContain('kubectl kustomize k8s/migrations');
  });
});

describe('Dependabot', () => {
  it('updates GitHub Actions weekly', () => {
    const config = read('.github/dependabot.yml');
    expect(config).toMatch(/package-ecosystem: github-actions/);
    expect(config).toMatch(/interval: weekly/);
  });
});

describe('ignore files', () => {
  it('keep .release out of git and out of the Docker build context', () => {
    expect(read('.gitignore')).toMatch(/^\.release\/?$/m);
    expect(read('.dockerignore')).toMatch(/^\.release\/?$/m);
  });
});
