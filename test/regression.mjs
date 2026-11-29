// 回归测试：覆盖走读中发现并修复的五个问题
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalize, DEFAULT_CONFIG } from '../src/config.mjs';
import { resolveModel } from '../src/models.mjs';
import { startServer } from '../src/proxy.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function check(name, fn) {
  try {
    fn();
    console.log(`✓ ${name}`);
  } catch (err) {
    console.error(`✗ ${name}: ${err.message}`);
    process.exitCode = 1;
  }
}

// 1. port:0 / idleTimeoutMs:0 不再被默认值吃掉
check('normalize 保留 port:0（随机端口）', () => {
  assert.equal(normalize({ port: 0 }).port, 0);
});
check('normalize 保留 idleTimeoutMs:0（禁用超时）', () => {
  assert.equal(normalize({ upstream: { idleTimeoutMs: 0 } }).upstream.idleTimeoutMs, 0);
});
check('normalize 非法值回退默认', () => {
  assert.equal(normalize({ port: 'abc' }).port, DEFAULT_CONFIG.port);
  assert.equal(
    normalize({ upstream: { idleTimeoutMs: 'x' } }).upstream.idleTimeoutMs,
    DEFAULT_CONFIG.upstream.idleTimeoutMs,
  );
});

// 2. exact 不再命中原型链
for (const key of ['toString', 'constructor', '__proto__']) {
  check(`${key} 不命中 Object.prototype`, () => {
    const r = resolveModel(key, { exact: {} });
    assert.notEqual(r.rule, 'exact');
    assert.equal(typeof r.model, 'string');
  });
}
check('正常 exact 仍生效', () => {
  const r = resolveModel('claude-sonnet-5', { exact: { 'claude-sonnet-5': 'qwen-max' } });
  assert.equal(r.model, 'qwen-max');
  assert.equal(r.rule, 'exact');
});
check('非字符串 exact 值被忽略', () => {
  const r = resolveModel('m', { exact: { m: { bad: true } } });
  assert.equal(typeof r.model, 'string');
  assert.notEqual(r.rule, 'exact');
});

// 3. health 不暴露 exact 明细表
const config = normalize({
  host: '127.0.0.1',
  port: 0,
  upstream: { baseUrl: 'http://127.0.0.1:1/apps/anthropic', apiKey: 'sk-test' },
  models: { sonnet: 'deepseek-sonnet', exact: { secret: 'internal-model' } },
});
const server = await startServer(config, { log: () => {} });
try {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/__ccs/health`);
  const info = await res.json();
  const text = JSON.stringify(info);
  check('health 返回档位映射', () => assert.equal(info.models.sonnet, 'deepseek-sonnet'));
  check('health 不暴露 exact 字段', () => assert.equal(Object.hasOwn(info.models, 'exact'), false));
  check('health 响应无 exact 明细', () => assert.equal(text.includes('internal-model'), false));
} finally {
  server.close();
}

// 4. --config 缺值不再把环境变量设成字符串 "undefined"
check('--config 缺值时报错退出', () => {
  const result = spawnSync(process.execPath, [path.join(ROOT, 'bin/ccs.mjs'), '--config'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--config/);
});

console.log(process.exitCode ? '\n有失败项' : '\n全部通过');
