// 跨版本可用的测试入口。
//
// 不用 `node --test "tests/**/*.test.js"`：那是 Node 21+ 的 glob 支持，
// 而 package.json 声明的是 >=18.19。这里自己枚举文件再传给 --test，
// 18 与 24 上是同一个行为。
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const files = readdirSync(join(ROOT, 'tests'))
  .filter((name) => name.endsWith('.test.js'))
  .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  .map((name) => join('tests', name));

if (!files.length) {
  console.error('tests/ 下没有找到 *.test.js');
  process.exit(1);
}

const result = { failed: 0 };
// 逐个文件串行跑，而不是一次 `node --test <全部文件>`：
// 后者会并行执行测试文件，而 build.test.js 会重写 skill/bundle/，
// 与其它文件对同一批文件的读取/复制会撞车（Windows 上是 EBUSY，
// Linux 上可能读到写了一半的文件）。串行最确定，也不依赖
// Node 版本是否支持 --test-concurrency。
for (const file of files) {
  const run = spawnSync(process.execPath, ['--test', file], { cwd: ROOT, stdio: 'inherit' });
  if (run.status === null || run.status !== 0) result.failed += 1;
}
process.exit(result.failed ? 1 : 0);
