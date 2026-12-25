// rename_session 工具注册契约护栏。
//
// 真实 bug（2026-12-26）：工具定义里漏写 `output`，而官方 defineTool 第 314 行直接读
// `options.output.render` → 抛 TypeError → 被 registerRenameSessionTool 的 try/catch 吞掉
// → 工具列表里静默消失，新会话也用不了。
//
// 这条测试用**真实的 defineTool** 跑一遍注册，缺 output / 参数结构不对都会立刻红。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { depsReady, skipReason } from './helpers/host-deps.mjs';

const { defineTool } = depsReady ? await import('@deepseek-ai/dsh-tools') : {};
const { registerRenameSessionTool } = depsReady ? await import('../../lib/features/rename/tool.js') : {};

function registerOne() {
  const registered = [];
  registerRenameSessionTool({
    ctx: { get: () => ({}), effect: () => {} },
    tools: { register: (tool) => registered.push(tool) },
    defineTool,
  });
  return registered;
}

test('rename_session 能被官方 defineTool 校验并注册', { skip: skipReason }, () => {
  const registered = registerOne();
  assert.equal(registered.length, 1, '工具应成功注册（漏 output 会被 defineTool 抛错并吞掉）');
  assert.equal(registered[0].name, 'rename_session');
  assert.ok(registered[0].output && typeof registered[0].output.render === 'function', 'output.render 必填');
});

test('rename_session 的 parameters 含 sessionId 与 title', { skip: skipReason }, () => {
  const registered = registerOne();
  const params = registered[0]?.parameters ?? {};
  const keys = Object.keys(params.properties ?? params);
  assert.ok(keys.includes('sessionId'), '缺 sessionId');
  assert.ok(keys.includes('title'), '缺 title');
});
