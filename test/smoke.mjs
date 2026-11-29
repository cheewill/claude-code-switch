// 端到端冒烟测试：本地假上游 + 代理，验证模型映射、认证覆盖、SSE 透传、count_tokens 兜底。
import http from 'node:http';
import assert from 'node:assert/strict';
import { startServer } from '../src/proxy.mjs';
import { normalize } from '../src/config.mjs';

const received = [];

const upstream = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    const parsed = body ? JSON.parse(body) : null;
    received.push({ url: req.url, headers: req.headers, body: parsed });

    if (req.url.includes('/count_tokens')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'nope' } }));
      return;
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
    });
    res.write('event: message_start\ndata: {"type":"message_start"}\n\n');
    res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  });
});

await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
const upstreamPort = upstream.address().port;

const config = normalize({
  host: '127.0.0.1',
  port: 0,
  upstream: {
    baseUrl: `http://127.0.0.1:${upstreamPort}/apps/anthropic`,
    apiKey: 'sk-test',
    auth: 'both',
  },
  models: {
    sonnet: 'deepseek-v4.1-flash-1017',
    opus: 'qwen3.8-flash',
    fable: '',
    haiku: '',
    default: '',
    exact: { 'claude-opus-4-5': 'qwen-max' },
  },
});

const logs = [];
const proxy = await startServer(config, { log: (line) => logs.push(line) });
const proxyPort = proxy.address().port;
const base = `http://127.0.0.1:${proxyPort}`;

// 1. sonnet 档位映射 + [1m] 剥离 + 认证覆盖 + SSE 透传
{
  received.length = 0;
  const res = await fetch(`${base}/v1/messages?beta=true`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': 'client-key-should-be-replaced',
      authorization: 'Bearer client-token',
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({ model: 'claude-sonnet-5-5[1m]', stream: true, messages: [] }),
  });
  const text = await res.text();

  assert.equal(res.status, 200);
  assert.match(text, /message_start/);
  assert.match(text, /message_stop/);

  const hit = received[0];
  assert.equal(hit.url, '/apps/anthropic/v1/messages?beta=true');
  assert.equal(hit.body.model, 'deepseek-v4.1-flash-1017');
  assert.equal(hit.headers['x-api-key'], 'sk-test');
  assert.equal(hit.headers.authorization, 'Bearer sk-test');
  assert.equal(hit.headers['anthropic-version'], '2023-06-01');
  console.log('✓ sonnet 映射 / [1m] 剥离 / 认证覆盖 / SSE 透传');
}

// 2. opus 档位
{
  received.length = 0;
  await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-opus-5-5', messages: [] }),
  }).then((r) => r.text());
  assert.equal(received[0].body.model, 'qwen3.8-flash');
  console.log('✓ opus 映射');
}

// 3. 精确名覆盖优先于档位
{
  received.length = 0;
  await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-opus-4-5', messages: [] }),
  }).then((r) => r.text());
  assert.equal(received[0].body.model, 'qwen-max');
  console.log('✓ exact 覆盖优先');
}

// 4. 未配置档位时只剥离 [1m]，原模型名透传
{
  received.length = 0;
  await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-haiku-4-5[1m]', messages: [] }),
  }).then((r) => r.text());
  assert.equal(received[0].body.model, 'claude-haiku-4-5');
  console.log('✓ 无映射时剥离 [1m] 并透传');
}

// 5. count_tokens 上游 404 时本地估算
{
  received.length = 0;
  const res = await fetch(`${base}/v1/messages/count_tokens`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-sonnet-5-5', messages: [{ role: 'user', content: '你好世界'.repeat(100) }] }),
  });
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.ok(json.input_tokens > 0);
  console.log(`✓ count_tokens 404 兜底 (input_tokens=${json.input_tokens})`);
}

// 6. 健康检查
{
  const info = await fetch(`${base}/__ccs/health`).then((r) => r.json());
  assert.equal(info.ok, true);
  assert.equal(info.upstream, `http://127.0.0.1:${upstreamPort}/apps/anthropic`);
  console.log('✓ /__ccs/health');
}

assert.ok(logs.some((line) => line.includes('claude-sonnet-5-5[1m] -> deepseek-v4.1-flash-1017')));
console.log('✓ 请求日志');

proxy.close();
upstream.close();
console.log('\n全部通过');