import http from 'node:http';
import https from 'node:https';
import { resolveModel } from './models.mjs';

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const JSON_TYPE = /application\/(?:[^;]+\+)?json/i;

function joinTargetUrl(baseUrl, incoming) {
  return new URL(`${baseUrl.replace(/\/+$/, '')}${incoming.pathname}${incoming.search}`);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function estimateInputTokens(body) {
  const payload = body?.messages ?? body?.system ?? body ?? '';
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return Math.max(1, Math.ceil(text.length / 4));
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': body.length,
  });
  res.end(body);
}

function sendError(res, status, type, message) {
  sendJson(res, status, { type: 'error', error: { type, message } });
}

function buildUpstreamHeaders(req, body, config) {
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (HOP_BY_HOP.has(key)) continue;
    // 认证、长度、编码由代理重新决定
    if (key === 'host' || key === 'content-length' || key === 'accept-encoding') continue;
    if (key === 'authorization' || key === 'x-api-key') continue;
    headers[key] = value;
  }

  if (body.length > 0) headers['content-length'] = String(body.length);
  if (!headers['anthropic-version']) headers['anthropic-version'] = '2023-06-01';

  const { apiKey, auth, headers: extra } = config.upstream;
  if (apiKey && auth !== 'bearer') headers['x-api-key'] = apiKey;
  if (apiKey && auth !== 'x-api-key') headers.authorization = `Bearer ${apiKey}`;
  for (const [key, value] of Object.entries(extra || {})) headers[key.toLowerCase()] = value;

  return headers;
}

function copyResponseHeaders(upstreamRes) {
  const headers = {};
  for (const [key, value] of Object.entries(upstreamRes.headers)) {
    if (HOP_BY_HOP.has(key.toLowerCase())) continue;
    headers[key] = value;
  }
  return headers;
}

export function createProxyServer(config, { log = console.log } = {}) {
  const startedAt = Date.now();
  const transport = new URL(config.upstream.baseUrl).protocol === 'https:' ? https : http;
  const agent = new transport.Agent({ keepAlive: true });

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    const incoming = new URL(req.url, 'http://localhost');

    if (incoming.pathname === '/__ccs/health') {
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
        listen: `${config.host}:${config.port}`,
        upstream: redactUrl(config.upstream.baseUrl),
        // 只回传档位映射供 status 显示，不暴露 exact 明细表
        models: Object.fromEntries(
          ['sonnet', 'opus', 'fable', 'haiku', 'default'].map((tier) => [tier, config.models[tier]]),
        ),
      });
      return;
    }

    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      sendError(res, 400, 'invalid_request_error', `读取请求体失败: ${err.message}`);
      return;
    }

    const isJson = JSON_TYPE.test(req.headers['content-type'] || '');
    let parsed = null;
    let mapped = null;

    if (isJson && body.length > 0) {
      try {
        parsed = JSON.parse(body.toString('utf8'));
      } catch {
        // 非 JSON 体原样转发
      }
      if (parsed && typeof parsed.model === 'string') {
        const result = resolveModel(parsed.model, config.models);
        mapped = result;
        if (result.model !== parsed.model) {
          parsed.model = result.model;
          body = Buffer.from(JSON.stringify(parsed));
        }
      }
    }

    let target;
    try {
      target = joinTargetUrl(config.upstream.baseUrl, incoming);
    } catch (err) {
      sendError(res, 500, 'api_error', `上游地址无效: ${err.message}`);
      return;
    }

    const isCountTokens = incoming.pathname.endsWith('/count_tokens');
    const upstreamReq = transport.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || undefined,
        method: req.method,
        path: `${target.pathname}${target.search}`,
        headers: buildUpstreamHeaders(req, body, config),
        agent,
      },
      (upstreamRes) => {
        // 部分第三方上游没有 count_tokens，退回本地估算，避免 Claude Code 报错
        if (isCountTokens && upstreamRes.statusCode === 404) {
          upstreamRes.resume();
          const input = estimateInputTokens(parsed);
          logLine(req, mapped, 200, started, 'count_tokens 本地估算');
          sendJson(res, 200, { input_tokens: input });
          return;
        }

        res.writeHead(upstreamRes.statusCode || 502, copyResponseHeaders(upstreamRes));
        upstreamRes.pipe(res);
        upstreamRes.on('end', () => logLine(req, mapped, upstreamRes.statusCode, started));
        upstreamRes.on('error', (err) => {
          logLine(req, mapped, 'stream-error', started, err.message);
          res.destroy(err);
        });
      },
    );

    const idleTimeoutMs = Number(config.upstream.idleTimeoutMs);
    if (idleTimeoutMs > 0) {
      upstreamReq.setTimeout(idleTimeoutMs, () => {
        upstreamReq.destroy(new Error(`上游 ${idleTimeoutMs}ms 无响应`));
      });
    }

    upstreamReq.on('error', (err) => {
      logLine(req, mapped, 'error', started, err.message);
      if (!res.headersSent) {
        sendError(res, 502, 'api_error', `转发到上游失败: ${err.message}`);
      } else {
        res.destroy(err);
      }
    });

    res.on('close', () => {
      if (!res.writableEnded) upstreamReq.destroy();
    });

    upstreamReq.end(body.length > 0 ? body : undefined);
  });

  server.on('clientError', (err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });

  function logLine(req, mapped, status, started, extra = '') {
    const ms = Date.now() - started;
    const model = mapped
      ? `${mapped.original}${mapped.mapped ? ` -> ${mapped.model}` : ''}`
      : '-';
    log(`[ccs] ${req.method} ${req.url} ${model} ${status} ${ms}ms${extra ? ` (${extra})` : ''}`);
  }

  server.on('close', () => agent.destroy());
  return server;
}

function redactUrl(raw) {
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return raw;
  }
}

export function startServer(config, options = {}) {
  const server = createProxyServer(config, options);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => resolve(server));
  });
}