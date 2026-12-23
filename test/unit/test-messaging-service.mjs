// 对外服务 sessionConductorMessaging 的契约护栏。
//
// 背景：别的插件（通知类）要投递消息到会话，不应该 import 本包（包间硬耦合 + import 即拉整张模块图），
// 而应通过 ctx 服务拿。这条测试钉住「服务确实被 provide 出来、名字与方法没跑偏」。
//
// 【为什么用源码契约而不是跑 apply】
//   跑 apply 需要 mock 几十个宿主服务（agents / sessions / sessionController / webServer / tools …），
//   这里要守的只是「注册语句还在、名字没改、方法还在」——读 apply.js 足够，且不会因宿主服务多一个少一个而误红。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const SERVICE_NAME = 'sessionConductorMessaging';

test('apply.js 提供了 ctx.provide("sessionConductorMessaging") 服务', () => {
  const src = readFileSync(join(ROOT, 'lib', 'apply.js'), 'utf8');
  assert.ok(
    src.includes(`ctx.provide("${SERVICE_NAME}"`),
    `apply.js 里应出现 ctx.provide("${SERVICE_NAME}", ...) —— 缺了别的插件就拿不到服务`,
  );
});

test('服务对象同时暴露 send 与 sendMessageToSession', () => {
  const src = readFileSync(join(ROOT, 'lib', 'apply.js'), 'utf8');
  assert.match(src, /send:\s*\(sessionId, text, options = \{\}\)\s*=>\s*sendMessageToSession\(/, 'send 应转发到 sendMessageToSession');
  assert.match(src, /sendMessageToSession,/, '服务对象应含 sendMessageToSession 字段');
});

test('apply.js 真的 import 了 sendMessageToSession（否则 provide 时 ReferenceError）', () => {
  const src = readFileSync(join(ROOT, 'lib', 'apply.js'), 'utf8');
  assert.match(
    src,
    /import\s*\{[^}]*sendMessageToSession[^}]*\}\s*from\s*['"]\.\/features\/continue\/session\.js['"]/,
    '缺 import 会像 1.0.0 那次 TASK_COMPLETION_CONVENTION 一样，被 try/catch 吞成静默失效',
  );
});
