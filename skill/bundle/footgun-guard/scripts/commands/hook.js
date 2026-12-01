import { relative, resolve } from 'node:path';
import { langOf } from '../engine/lang.js';
import { scanTargets } from '../engine/scan.js';
import { rulesFor } from '../registry.js';
import { loadConfig, applyConfig } from '../config.js';

const MAX_IN_MESSAGE = 6;

function render(findings, file, cwd) {
  const shown = findings.slice(0, MAX_IN_MESSAGE);
  const lines = [
    `FootgunGuard: ${findings.length} footgun(s) in ${relative(cwd, file) || file} (GuardList).`,
    '',
  ];
  for (const f of shown) {
    lines.push(`- L${f.line} [${f.severity}] ${f.listNo} ${f.title}`);
    if (f.snippet) lines.push(`  ${f.snippet}`);
    lines.push(`  fix: ${f.fix}`);
  }
  if (findings.length > shown.length) lines.push(`- ...and ${findings.length - shown.length} more (run: node src/cli.js detect ${relative(cwd, file)})`);
  lines.push('');
  lines.push('Fix these before calling the change done. If one cannot be fixed here, say so and why in your reply.');
  return lines.join('\n');
}

// 第③层：把单个文件的发现渲染成给模型的文本。插件在 post-execute 里调用它；
// 始终是"提示"，不阻塞，退出码恒为 0。
export function runHook(argv) {
  if (process.env.FOOTGUN_GUARD_HOOK_DISABLED) return 0;
  try {
    return runHookBody(argv);
  } catch (err) {
    // hook 自己崩掉不能让编辑静默失守：至少留一行可查的 stderr，退出码仍是 0
    // （宿主把非零退出当 hook 失败，会打断正常的编辑流程）。
    const reason = err && err.message ? err.message : String(err);
    process.stderr.write(`[footgun-guard] hook 内部错误，本次未提醒：${reason}\n`);
    return 0;
  }
}

function runHookBody(argv) {
  const fileArgIndex = argv.indexOf('--file');
  const file = fileArgIndex !== -1 ? argv[fileArgIndex + 1] : null;
  // 没有 --file 就没有可扫的目标：不为了读输入把终端挂住。
  if (!file) return 0;

  const abs = resolve(process.cwd(), file);
  const lang = langOf(abs);
  if (!lang) return 0;

  const config = loadConfig(process.cwd());
  if (config.configError) {
    process.stderr.write(`[footgun-guard] 配置无效，已使用默认值：${config.configError}\n`);
  }
  const result = scanTargets([abs], { rulesFor, cwd: config.root || process.cwd() });
  // 文件读不了/不在（比如宿主传了临时路径）不能装成"没有发现"。
  for (const err of result.errors) {
    process.stderr.write(`[footgun-guard] ${err.file}: ${err.message}\n`);
  }
  // 跳过与截断同样要报：>2MB 的文件被跳过时，静默返回 0 就是假的"干净"。
  for (const skip of result.skipped) {
    process.stderr.write(`[footgun-guard] 跳过 ${skip.file}（${skip.message}）\n`);
  }
  if (result.capped.length) {
    process.stderr.write(`[footgun-guard] 规则 ${result.capped.join(', ')} 命中超过 20 条，输出已截断\n`);
  }
  const findings = applyConfig(result.findings, config);
  if (!findings.length) return 0;

  process.stdout.write(render(findings, abs, config.root || process.cwd()) + '\n');
  return 0;
}
