import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const script = readFileSync(new URL('../../../scripts/release-local.sh', import.meta.url), 'utf8');
const TOOLS = ['git', 'tar', 'sed', 'grep', 'head', 'tr', 'ls', 'mktemp', 'rm', 'mv', 'mkdir', 'cat', 'env', 'bash', 'sh', 'dirname', 'basename'];
const dirs: string[] = [];

const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
const which = (tool: string) => spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
const write = (file: string, content: string, mode?: number) => {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content);
  if (mode) chmodSync(file, mode);
};

// An isolated PATH: the real basic tools plus stub docker and kubectl that only log their calls.
function setup(options: { withKubectl?: boolean; withDocker?: boolean } = {}) {
  const bin = tempDir('release-bin-');
  const log = join(bin, 'calls.log');
  for (const tool of TOOLS) symlinkSync(which(tool), join(bin, tool));
  if (options.withDocker !== false) {
    // On a build, also record what the build context folder holds at that moment (it is deleted afterwards).
    write(join(bin, 'docker'), `#!/bin/sh\necho "docker $*" >> "${log}"\n[ "$1" = context ] && echo "\${STUB_CONTEXT:-colima}"\nif [ "$1" = build ]; then for last; do :; done; ls -a "$last" > "${log}.context"; fi\nexit 0\n`, 0o755);
  }
  if (options.withKubectl !== false) {
    write(join(bin, 'kubectl'), `#!/bin/sh\necho "kubectl $*" >> "${log}"\ncase "$1" in\n kustomize) echo "image: \${STUB_RENDER_IMAGE:-rag-app:local}";;\n config) echo stub-context;;\nesac\nexit 0\n`, 0o755);
  }

  const repo = tempDir('release-repo-');
  write(join(repo, 'scripts/release-local.sh'), script);
  write(join(repo, 'docker/Dockerfile'), 'FROM scratch\n');
  write(join(repo, 'k8s/overlays/local/kustomization.yaml'), 'namespace: app\n');
  write(join(repo, 'k8s/migrations/kustomization.yaml'), 'namespace: app\n');
  write(join(repo, '.gitignore'), '.release/\nignored-secret.txt\n');
  const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'init');

  const run = (env: Record<string, string> = {}) => {
    const result = spawnSync('bash', ['scripts/release-local.sh'], {
      cwd: repo, encoding: 'utf8', env: { PATH: bin, HOME: repo, TMPDIR: tmpdir(), ...env },
    });
    const calls = existsSync(log) ? readFileSync(log, 'utf8') : '';
    const context = existsSync(`${log}.context`) ? readFileSync(`${log}.context`, 'utf8') : '';
    return { ...result, calls, context };
  };
  const tag = git('rev-parse', '--short=12', 'HEAD').stdout.trim();
  const revision = git('rev-parse', 'HEAD').stdout.trim();
  return { repo, run, tag, revision, git };
}

afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

describe('npm run release:local', () => {
  it('refuses an untracked file and builds nothing', () => {
    const { repo, run } = setup();
    writeFileSync(join(repo, 'stray.txt'), 'x');
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('uncommitted or untracked');
    expect(result.calls).not.toContain('docker build');
  });

  it('refuses when DOCKER_HOST is set', () => {
    const result = setup().run({ DOCKER_HOST: 'tcp://example:2375' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('DOCKER_HOST');
    expect(result.calls).not.toContain('docker build');
  });

  it('refuses a Docker context that is not colima', () => {
    const result = setup().run({ STUB_CONTEXT: 'default' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("not 'colima'");
    expect(result.calls).not.toContain('docker build');
  });

  it('accepts another context named in RELEASE_DOCKER_CONTEXT', () => {
    const result = setup().run({ STUB_CONTEXT: 'other', RELEASE_DOCKER_CONTEXT: 'other' });
    expect(result.status).toBe(0);
  });

  it('refuses when kubectl is missing', () => {
    const result = setup({ withKubectl: false }).run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('kubectl is not installed');
  });

  it('refuses when the two namespaces differ', () => {
    const { repo, run, git } = setup();
    writeFileSync(join(repo, 'k8s/migrations/kustomization.yaml'), 'namespace: other\n');
    git('commit', '-qam', 'change namespace');
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("differs from the migration namespace");
    expect(result.calls).not.toContain('docker build');
  });

  it('builds the tagged image, writes both manifests and only prints the cluster steps', () => {
    const { repo, run, tag, revision } = setup();
    const result = run();
    expect(result.status).toBe(0);
    expect(result.calls).toContain(`-t rag-app:${tag}`);
    expect(result.calls).toContain(`--label org.opencontainers.image.revision=${revision}`);
    for (const file of ['app.yaml', 'migrations.yaml']) {
      expect(readFileSync(join(repo, '.release', tag, file), 'utf8')).toContain(`image: rag-app:${tag}`);
    }
    expect(result.stdout).toContain('kubectl delete job rag-migrations -n app --ignore-not-found');
    expect(result.stdout).toContain(`kubectl apply -f .release/${tag}/migrations.yaml`);
    expect(result.stdout).toContain('kubectl wait --for=condition=complete job/rag-migrations -n app --timeout=300s');
    expect(result.stdout).toContain(`kubectl apply -f .release/${tag}/app.yaml`);
    expect(result.stdout).toContain('kubectl rollout status deployment/rag-app -n app --timeout=180s');
    expect(result.stdout).toContain('A rollback does not undo migrations.');
    expect(result.calls).not.toMatch(/kubectl (apply|delete|wait|rollout)/);
  });

  it('lists an earlier release folder as a rollback candidate', () => {
    const { repo, run, tag } = setup();
    mkdirSync(join(repo, '.release', 'aaaaaaaaaaaa'), { recursive: true });
    const result = run();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('kubectl apply -f .release/aaaaaaaaaaaa/app.yaml');
    expect(result.stdout.split('To roll back')[1]).not.toContain(`.release/${tag}/`);
  });

  it('fails on an unexpected rendered image and leaves an earlier release folder untouched', () => {
    const { repo, run, tag } = setup();
    const earlier = join(repo, '.release', tag, 'app.yaml');
    write(earlier, 'earlier good release');
    const result = run({ STUB_RENDER_IMAGE: 'other:1' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`does not use image: rag-app:${tag}`);
    expect(readFileSync(earlier, 'utf8')).toBe('earlier good release');
    expect(readdirSync(join(repo, '.release')).filter((name) => name.startsWith('.stage.'))).toEqual([]);
  });

  it('fails when a rendered file still holds the local tag or a placeholder', () => {
    const { run } = setup();
    const result = run({ STUB_RENDER_IMAGE: 'rag-app:sha256-placeholder' });
    expect(result.status).toBe(1);
  });

  it('refuses when docker is missing', () => {
    const result = setup({ withDocker: false }).run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('docker is not installed');
  });

  it('builds from the committed files only, so an ignored local file never reaches the image', () => {
    const { repo, run } = setup();
    writeFileSync(join(repo, 'ignored-secret.txt'), 'do not ship');
    const result = run();
    expect(result.status).toBe(0);
    expect(result.context).toContain('docker');
    expect(result.context).not.toContain('ignored-secret.txt');
    expect(result.context).not.toContain('.release');
  });

  it('replaces the folder of an earlier run on the same commit', () => {
    const { repo, run, tag } = setup();
    write(join(repo, '.release', tag, 'old.txt'), 'left from an earlier run');
    const result = run();
    expect(result.status).toBe(0);
    expect(existsSync(join(repo, '.release', tag, 'old.txt'))).toBe(false);
    expect(existsSync(join(repo, '.release', tag, 'app.yaml'))).toBe(true);
    expect(readdirSync(join(repo, '.release')).filter((name) => name.startsWith('.stage.'))).toEqual([]);
  });

  it('lists earlier releases newest first', () => {
    const { repo, run } = setup();
    for (const [name, year] of [['aaaaaaaaaaaa', 2020], ['bbbbbbbbbbbb', 2022]] as const) {
      mkdirSync(join(repo, '.release', name), { recursive: true });
      utimesSync(join(repo, '.release', name), new Date(`${year}-01-01`), new Date(`${year}-01-01`));
    }
    const result = run();
    const listed = result.stdout.split('To roll back')[1];
    expect(listed.indexOf('bbbbbbbbbbbb')).toBeGreaterThan(-1);
    expect(listed.indexOf('bbbbbbbbbbbb')).toBeLessThan(listed.indexOf('aaaaaaaaaaaa'));
  });
});
