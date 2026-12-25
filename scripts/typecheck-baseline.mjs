#!/usr/bin/env node
// typecheck-baseline.mjs —— TS 检查的基线门禁（只准降不准升）。
//
// 为什么需要基线而不是直接 `tsc` 退出码：
//   存量 JS 的 JSDoc 里返回类型多为联合类型（{ok:true,...} | {error:string}），
//   JS 调用处靠 `if (r.error)` 窄化，TS 在 checkJs 下不认，产生约 500 条同模式噪音。
//   逐个改 JSDoc 会牵动上百处、收益低；但我们**绝不能**因此放弃 TS 检查——
//   它已经抓出 3 个真漏 import、1 个错路径、3 处 JSDoc 语法错，以及 rename_session 缺 output 这类致命 bug。
//
// 门禁规则：
//   1. 语法/模块解析类错误（TS1005 / TS1016 / TS1064 / TS2304 / TS2305 / TS2307 / TS8032）必须为 0；
//   2. 其余错误总数不得超过基线（scripts/tsc-baseline.txt），新增代码不许带新错误；
//   3. 基线只可向下调整（修掉一批后重新生成），不会自动上升。
//
// 用法：node scripts/typecheck-baseline.mjs [--update-baseline]
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE_FILE = join(ROOT, 'scripts', 'tsc-baseline.txt');
const HARD_ERROR_CODES = new Set(['TS1005', 'TS1016', 'TS1064', 'TS2304', 'TS2305', 'TS2307', 'TS8032']);

function runTsc() {
  // tsc 从环境变量 DSH_TSC 取，默认用项目自带；CIFS 上 .bin 软链不可建，允许外部指定
  const tsc = process.env.DSH_TSC || join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  try {
    return execFileSync(process.execPath, [tsc, '--noEmit', '-p', join(ROOT, 'tsconfig.json')], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    return `${error.stdout ?? ''}${error.stderr ?? ''}`;
  }
}

const output = runTsc();
const errors = [...output.matchAll(/error (TS\d+):/g)].map((m) => m[1]);
const hardErrors = errors.filter((code) => HARD_ERROR_CODES.has(code));
const total = errors.length;

if (process.argv.includes('--update-baseline')) {
  writeFileSync(BASELINE_FILE, `${total}\n`, 'utf8');
  console.log(`基线已更新为 ${total} 条`);
  process.exit(0);
}

const baseline = Number(readFileSync(BASELINE_FILE, 'utf8').trim());
console.log(`TS 检查：硬错误 ${hardErrors.length}（须为 0）｜总数 ${total} / 基线 ${baseline}`);

if (hardErrors.length > 0) {
  console.error('存在不可豁免的语法/模块解析错误：');
  for (const line of output.split('\n').filter((l) => /error (TS1005|TS1016|TS1064|TS2304|TS2305|TS2307|TS8032):/.test(l))) {
    console.error('  ' + line);
  }
  process.exit(1);
}
if (total > baseline) {
  console.error(`错误总数 ${total} 超过基线 ${baseline}（新增 ${total - baseline} 条），不允许`);
  process.exit(1);
}
console.log('✅ TS 检查通过');
