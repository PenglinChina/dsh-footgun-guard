import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BUILD = join(ROOT, 'scripts', 'build.mjs');
const OUT = join(ROOT, 'skill', 'bundle', 'footgun-guard');

const run = (args) => spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8' });

test('build regenerates the bundled skill and --check then passes', () => {
  const build = run([BUILD]);
  assert.equal(build.status, 0, build.stderr);
  const check = run([BUILD, '--check']);
  assert.equal(check.status, 0, check.stderr || check.stdout);
});

test('the bundle ships SKILL.md, reference/ and a runnable engine', () => {
  assert.ok(existsSync(join(OUT, 'SKILL.md')), 'missing SKILL.md');
  assert.ok(existsSync(join(OUT, 'reference', 'common.md')), 'missing reference/common.md');
  assert.ok(existsSync(join(OUT, 'reference', 'c.md')), 'missing reference/c.md');
  assert.ok(existsSync(join(OUT, 'scripts', 'cli.js')), 'missing scripts/cli.js');
  assert.ok(existsSync(join(OUT, 'scripts', 'package.json')), 'scripts need their own package.json for ESM');
});

test('rendered SKILL.md has valid frontmatter and no placeholders', () => {
  const text = readFileSync(join(OUT, 'SKILL.md'), 'utf8');
  assert.doesNotMatch(text, /\{\{[a-z-]+\}\}/, 'unrendered placeholder');
  assert.match(text, /^---\nname: footgun-guard\ndescription: "/, 'frontmatter shape');
  // CLI 用技能目录内的相对路径，模型按 base directory 解析
  assert.match(text, /node scripts\/cli\.js context/);
  // 生成物必须能被识别为生成物，避免有人手改
  assert.match(text, /生成文件，请勿手改/);
});

test('the copied engine runs on its own and keeps exit codes', () => {
  const cli = join(OUT, 'scripts', 'cli.js');
  const bad = run([cli, 'detect', join(ROOT, 'fixtures', 'c', 'bad.c'), '--json']);
  assert.equal(bad.status, 2, 'findings must still mean exit code 2 from the copied engine');
  assert.ok(JSON.parse(bad.stdout).findings.length > 0);

  const clean = run([cli, 'detect', join(ROOT, 'fixtures', 'c', 'good.c')]);
  assert.equal(clean.status, 0);
});

test('--check fails on drift and passes again once regenerated', () => {
  const file = join(OUT, 'SKILL.md');
  const original = readFileSync(file, 'utf8');
  try {
    writeFileSync(file, `${original}\n<!-- 手改的漂移 -->\n`, 'utf8');
    const drifted = run([BUILD, '--check']);
    assert.equal(drifted.status, 1, 'drift must fail the check');
    assert.match(drifted.stderr, /stale/);
  } finally {
    writeFileSync(file, original, 'utf8');
  }
  assert.equal(run([BUILD, '--check']).status, 0);
});

test('package.json is a publishable DSH bundle manifest', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.notEqual(pkg.private, true, 'the package must be publishable: npm rejects private packages');
  assert.equal(pkg.name, 'dsh-footgun-guard');
  assert.equal(pkg.version, '0.1.0');
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(pkg.publishConfig.access, 'public');
  assert.ok(existsSync(join(ROOT, 'icon.svg')), 'missing icon.svg');
  assert.ok(existsSync(join(ROOT, 'locale', 'en.json')), 'missing locale/en.json');
  assert.ok(existsSync(join(ROOT, 'locale', 'zh.json')), 'missing locale/zh.json');
});
