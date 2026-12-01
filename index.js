// FootgunGuard · DSH 插件
//
// 这个插件只服务 DeepSeek Harness，做三件事：
//   ① 技能层：把打包好的 skill（80 条 GuardList）注册进 ctx.skills，模型可随时加载；
//   ② 反馈层：监听 tools/post-execute，编辑类工具写完后扫描并把发现折进
//      additionalContexts（永远非阻塞、不改工具结果）；
//   ③ 门禁层（可选，默认关）：监听 tools/pre-execute，对 error 级发现返回 deny。
//
// 接线依据（已在本机 DSH 源码中核实）：
// - tools/post-execute 是 waterfall，签名 (exec, result, next)；必须先 await next()，
//   再把内容折进返回值的 additionalContexts。异常会被隔离，不会打断工具调用。
// - tools/pre-execute 返回 { kind:'deny', reason, info } 才能真的拦住写入。
// - 编辑类工具名与参数：write/edit/apply_patch/str_replace_editor，路径在 exec.arguments.file_path。
// - 不要用 fs/observed 判断"被写入"：读文件也会发。
// - ctx.skills.register(definition) 注册 in-memory 技能，返回 disposer；
//   resourceBase 指向技能目录，模型据此解析 reference/ 与 scripts/ 的相对路径。
//
// 检测器的解析顺序（这样 bundle 目录单独拷走也能跑，仓库搬家也不会静默失效）：
//   1. $FOOTGUN_GUARD_BIN                  显式指定
//   2. <package>/src/cli.js                仓库内原地运行
//   3. <package>/skill/bundle/footgun-guard/scripts/cli.js   构建产物里的自包含副本
// 三者都没有时，往 stderr 报一次明确错误，然后什么也不做——宁可吵，不要静默。

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const name = 'footgun-guard';
export const inject = ['tools'];

const HERE = dirname(fileURLToPath(import.meta.url));
const MUTATORS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor']);

const SKILL_NAME = 'footgun-guard';
const SKILL_BUNDLE = join(HERE, 'skill', 'bundle', SKILL_NAME);
const SKILL_FILE = join(SKILL_BUNDLE, 'SKILL.md');

const CANDIDATES = [
  ['$FOOTGUN_GUARD_BIN', () => process.env.FOOTGUN_GUARD_BIN],
  ['repo', () => join(HERE, 'src', 'cli.js')],
  ['bundle', () => join(SKILL_BUNDLE, 'scripts', 'cli.js')],
];

export function resolveEngine() {
  for (const [source, path] of CANDIDATES) {
    const candidate = path();
    if (candidate && existsSync(candidate)) return { ok: true, path: candidate, source };
  }
  return { ok: false, path: null, source: null };
}

const engine = resolveEngine();
if (!engine.ok) {
  process.stderr.write(
    '[footgun-guard] 找不到检测器 cli.js：设 FOOTGUN_GUARD_BIN，或先跑 `node scripts/build.mjs`' +
      ' 生成技能包。本次加载不会做任何检查（编辑后不会提醒）。\n',
  );
}

// DSH 的 createUserMessage 只在宿主内可解析；独立跑测试时退化成同形状的对象。
let makeMessage = (spec) => Object.freeze({ ...spec, role: 'user', id: randomUUID() });
try {
  const mod = await import('@deepseek-ai/dsh-llm');
  if (typeof mod.createUserMessage === 'function') makeMessage = mod.createUserMessage;
} catch {
  /* 独立跑测试或未装宿主包时用上面的等价实现 */
}

// 生成文件缺失/损坏时只报一次，不要把插件整体拖垮。
let warned = false;
function warnOnce(what, err) {
  if (warned) return;
  warned = true;
  const detail = String((err && (err.stack || err.message)) || err || '未知错误')
    .trim()
    .split('\n')[0];
  process.stderr.write(`[footgun-guard] ${what}：${detail}\n`);
}

// 解析构建产物里的 SKILL.md：frontmatter 只有 name/description 两个键（build 保证）。
function readSkill() {
  const raw = readFileSync(SKILL_FILE, 'utf8').replace(/^\uFEFF/, '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  if (!m) throw new Error('SKILL.md 缺少 YAML frontmatter');
  const front = m[1];
  const nameLine = /^name\s*:\s*(.+)$/m.exec(front);
  const descLine = /^description\s*:\s*(.+)$/m.exec(front);
  if (!nameLine || !descLine) throw new Error('SKILL.md 缺少 name/description');
  const name = nameLine[1].trim();
  let description = descLine[1].trim();
  if (/^["']/.test(description)) {
    // build 用 JSON 字符串写 description；解析失败就退回原文，不让插件挂掉。
    try {
      description = JSON.parse(description);
    } catch {
      /* keep raw */
    }
  }
  const body = raw.slice(m[0].length).trim();
  return {
    name,
    description,
    content: body,
    path: SKILL_FILE,
    resourceBase: { kind: 'directory', path: SKILL_BUNDLE },
    source: 'bundled',
  };
}

// spawnSync 而不是 execFileSync：门禁要读 exit 2 的 stdout，同时还想拿到 stderr
// （引擎崩溃/配置告警都写在 stderr，execFileSync 成功时读不到）。
function run(args, cwd) {
  return spawnSync(process.execPath, [engine.path, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 3000,
    windowsHide: true,
  });
}

// 引擎失败必须可见：以前 catch 成空字符串，第③层就"静默地活着但什么都不说"。
function failureLine(what, err) {
  const detail = String((err && (err.stderr || err.message)) || err || '未知错误')
    .trim()
    .split('\n')[0];
  return `[footgun-guard] ${what}失败，本次没有提醒：${detail}`;
}

function scan(file) {
  if (!engine.ok) return '';
  const res = run(['hook', '--file', file], dirname(file));
  if (res.error || res.status !== 0) {
    return failureLine('第③层扫描', res.error || { stderr: res.stderr });
  }
  // hook 的告警（配置无效、文件读不了）写 stderr；有发现才写 stdout。
  const warnings = (res.stderr || '').trim();
  const body = (res.stdout || '').trim();
  return [warnings, body].filter(Boolean).join('\n');
}

function gateFindings(file) {
  if (!engine.ok) return [];
  const res = run(['detect', file, '--json'], dirname(file));
  let parsed = null;
  try {
    parsed = JSON.parse(res.stdout || '');
  } catch {
    parsed = null;
  }
  // detect 用退出码 2 表示"有发现"：stdout 仍是完整 JSON，门禁必须读出来。
  if (parsed && Array.isArray(parsed.findings)) {
    // "放行"也要说清楚没检查到什么，否则用户分不清"干净"与"没看"。
    if (Array.isArray(parsed.skipped) && parsed.skipped.length) {
      process.stderr.write(
        `[footgun-guard] 门禁跳过 ${parsed.skipped.length} 个超限文件（未检查）：${parsed.skipped[0].file}\n`,
      );
    }
    if (parsed.errors) {
      process.stderr.write(`[footgun-guard] 门禁有 ${parsed.errors} 个目标未能扫描，本次放行\n`);
    }
    if (parsed.configError) {
      process.stderr.write(`[footgun-guard] 配置无效，按默认值放行：${parsed.configError}\n`);
    }
    return parsed.findings;
  }

  // 没拿到 JSON 说明引擎真的崩了（不是 exit 2）：不能假装通过就完事，
  // 但也不能因为引擎自身的 bug 锁死写操作——报一次 stderr，然后放行。
  const detail = String(res.error ? res.error.message : (res.stderr || '引擎未返回 JSON'))
    .trim()
    .split('\n')[0];
  process.stderr.write(`[footgun-guard] 门禁扫描失败，本次放行：${detail}\n`);
  return [];
}

export function apply(ctx, config = {}) {
  const gate = config.gate === true;
  const gateSeverity = config.gateSeverity || 'error';

  // ① 技能层：注册打包好的 skill。技能注册失败不影响 hook。
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['skills'], (skillsCtx) => {
        try {
          const skill = readSkill();
          skillsCtx.effect(() => skillsCtx.skills.register(skill), 'footgun-guard: skill');
        } catch (err) {
          warnOnce('技能注册失败（先跑 `node scripts/build.mjs`）', err);
        }
      });
    } catch (err) {
      warnOnce('技能注册失败（宿主没有 skills 服务）', err);
    }
  }

  // ② 反馈层：编辑后回灌。永远不阻塞、不改工具结果。
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const downstream = await next();
    if (!engine.ok) return downstream;
    if (!MUTATORS.has(exec.name) || result.isError) return downstream;

    const file = exec.arguments && exec.arguments.file_path;
    if (typeof file !== 'string') return downstream;

    const text = scan(file);
    if (!text) return downstream;

    return {
      ...downstream,
      additionalContexts: [
        makeMessage({
          source: { kind: 'footgun-guard', form: 'notice', summary: 'FootgunGuard findings' },
          content: [{ type: 'text', text }],
        }),
        ...(downstream.additionalContexts || []),
      ],
    };
  });

  // ③ 门禁层（可选，默认关闭）：写入前直接拒绝。只在明确开启时生效，
  // 因为"拦截"会让 agent 无法完成合法修改；默认姿态是提示而不是拒绝。
  if (gate) {
    ctx.on('tools/pre-execute', async (exec, next) => {
      if (!engine.ok) return next();
      if (!MUTATORS.has(exec.name)) return next();
      const file = exec.arguments && exec.arguments.file_path;
      if (typeof file !== 'string') return next();

      const blocking = gateFindings(file).filter((f) => f.severity === gateSeverity);
      if (!blocking.length) return next();

      return {
        kind: 'deny',
        reason:
          `FootgunGuard blocked this write: ${blocking.length} blocking footgun(s) in ${file} — ` +
          blocking.map((f) => `L${f.line} ${f.title}`).join('; ') +
          '. Fix them, or set gate:false in the footgun-guard plugin config.',
        info: { name: 'FootgunGuardGate', code: 'FOOTGUN_BLOCKED' },
      };
    });
  }
}
