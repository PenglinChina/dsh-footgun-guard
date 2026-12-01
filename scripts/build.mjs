// 把 skill/ 渲染并打包成插件自带的技能包：
//
//   node scripts/build.mjs            生成 skill/bundle/footgun-guard/
//   node scripts/build.mjs --check    只校验磁盘与源是否一致（CI/测试用，漂移则退出 1）
//
// 生成物的形状固定为：
//   skill/bundle/footgun-guard/SKILL.md        渲染后的技能说明（frontmatter 只剩 name/description）
//   skill/bundle/footgun-guard/reference/*.md  各语言条目与 playbook（复制自 skill/reference）
//   skill/bundle/footgun-guard/scripts/…       检测器（复制自 src/，自包含）
//
// 生成物是分发产物，不是手写面：改规则改 src/、改技能文本改 skill/，然后重跑本脚本。
// 插件运行时读取这份产物注册 ctx.skills，所以 SKILL.md 里不能再留占位符。

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readGuardList } from '../src/guardlist.js';
import { manualRules } from '../src/registry.js';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CHECK = process.argv.includes('--check');
const SKILL_NAME = 'footgun-guard';
const TEMPLATE = join(ROOT, 'skill', 'SKILL.md');
const OUT = join(ROOT, 'skill', 'bundle', SKILL_NAME);

// 计数从 GuardList.txt 与注册表现算，不在这里写死。
const GL = readGuardList();
const VARS = { rules: String(GL.total), manual: String(manualRules().length) };

function splitFrontmatter(text) {
  // 容错：Windows 上编辑过的文件可能带 UTF-8 BOM，让 `^---` 匹配不到。
  const clean = text.replace(/^\uFEFF/, '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(clean);
  if (!m) throw new Error('SKILL.md 缺少 YAML frontmatter');
  return { frontmatter: m[1], body: clean.slice(m[0].length) };
}

// 取 description：支持一行标量、`>` 折叠块。结果压成一行（插件按单行解析）。
function readDescription(frontmatter) {
  const lines = frontmatter.split(/\r?\n/);
  const idx = lines.findIndex((line) => /^description\s*:/.test(line));
  if (idx === -1) throw new Error('SKILL.md frontmatter 缺少 description');
  const first = lines[idx].replace(/^description\s*:\s*/, '').trim();
  const parts = [];
  if (first && first !== '>' && first !== '|') parts.push(first);
  for (let i = idx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^[A-Za-z][\w-]*\s*:/.test(line.trim())) break; // 下一个顶层键
    if (!line.trim()) continue;
    parts.push(line.trim());
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function renderSkill(template) {
  const { frontmatter, body } = splitFrontmatter(template);
  const nameLine = /^name\s*:\s*(.+)$/m.exec(frontmatter);
  if (!nameLine) throw new Error('SKILL.md frontmatter 缺少 name');
  const name = nameLine[1].trim();
  if (name !== SKILL_NAME) throw new Error(`SKILL.md 的 name 必须是 ${SKILL_NAME}（当前 ${name}）`);

  const description = readDescription(frontmatter).replace(/\{\{(rules|manual)\}\}/g, (_, key) => VARS[key]);
  if (!description) throw new Error('SKILL.md 的 description 为空');
  const descLeft = description.match(/\{\{[a-z-]+\}\}/g);
  if (descLeft) throw new Error(`SKILL.md 的 description 还有未替换的占位符：${[...new Set(descLeft)].join(', ')}`);

  const renderedBody = body
    .trim()
    .replaceAll('{{cli}}', 'node scripts/cli.js')
    .replace(/\{\{(rules|manual)\}\}/g, (_, key) => VARS[key]);
  const left = renderedBody.match(/\{\{[a-z-]+\}\}/g);
  if (left) throw new Error(`SKILL.md 还有未替换的占位符：${[...new Set(left)].join(', ')}`);

  return [
    '---',
    `name: ${SKILL_NAME}`,
    `description: ${JSON.stringify(description)}`,
    '---',
    '',
    renderedBody,
    '',
    '---',
    '',
    '<!-- 生成文件，请勿手改：源在 skill/SKILL.md，改完跑 node scripts/build.mjs -->',
  ].join('\n') + '\n';
}

function listFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

// 期望的磁盘内容：路径 -> 内容
function plan() {
  const files = new Map();
  files.set(join(OUT, 'SKILL.md'), renderSkill(readFileSync(TEMPLATE, 'utf8')));

  for (const file of listFiles(join(ROOT, 'skill', 'reference'))) {
    files.set(
      join(OUT, 'reference', relative(join(ROOT, 'skill', 'reference'), file)),
      readFileSync(file, 'utf8'),
    );
  }
  for (const file of listFiles(join(ROOT, 'src'))) {
    files.set(
      join(OUT, 'scripts', relative(join(ROOT, 'src'), file)),
      readFileSync(file, 'utf8'),
    );
  }
  // src/ 是 ESM，复制出去后需要自己的 package.json 才能按模块解析
  files.set(join(OUT, 'scripts', 'package.json'), '{\n  "type": "module",\n  "private": true\n}\n');

  return files;
}

function main() {
  const files = plan();
  const drift = [];

  for (const [path, content] of files) {
    const rel = relative(ROOT, path).split('\\').join('/');
    if (CHECK) {
      if (!existsSync(path)) drift.push(`missing  ${rel}`);
      else if (readFileSync(path, 'utf8') !== content) drift.push(`stale    ${rel}`);
      continue;
    }
    // 内容没变就不写：避免无意义的 mtime 抖动，也减少与并发读取的撞车。
    if (existsSync(path) && readFileSync(path, 'utf8') === content) continue;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, 'utf8');
  }

  if (CHECK) {
    // 反向：磁盘上有、计划里没有的文件（改过名/删过规则留下的残留）
    if (!existsSync(OUT)) {
      drift.push(`missing  ${relative(ROOT, OUT).split('\\').join('/')}/`);
    } else {
      for (const file of listFiles(OUT)) {
        if (!files.has(file)) drift.push(`orphan   ${relative(ROOT, file).split('\\').join('/')}`);
      }
    }
    if (drift.length) {
      console.error(`生成物与源不一致（${drift.length} 处）：`);
      for (const line of drift.slice(0, 40)) console.error(`  ${line}`);
      if (drift.length > 40) console.error(`  …还有 ${drift.length - 40} 处`);
      console.error('\n跑 `node scripts/build.mjs` 重新生成。');
      process.exit(1);
    }
    console.log(`生成物与源一致：skill/bundle/${SKILL_NAME}，${files.size} 个文件。`);
    return;
  }

  console.log(`已生成技能包 skill/bundle/${SKILL_NAME}，共 ${files.size} 个文件。`);
}

main();
