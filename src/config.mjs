import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CONFIG_PATH = path.join(os.homedir(), '.claude-code-switch', 'config.json');

export const DEFAULT_CONFIG = {
  host: '127.0.0.1',
  port: 8787,
  upstream: {
    baseUrl: 'https://token-plan.maas.qianwenai.com/apps/anthropic',
    apiKey: '',
    // both | x-api-key | bearer —— 上游吃哪种认证就选哪种
    auth: 'both',
    headers: {},
    idleTimeoutMs: 600000,
  },
  models: {
    sonnet: '',
    opus: '',
    fable: '',
    haiku: '',
    default: '',
    exact: {},
  },
};

export function configPath() {
  return process.env.CCS_CONFIG || DEFAULT_CONFIG_PATH;
}

export function loadConfig(file = configPath()) {
  if (!fs.existsSync(file)) {
    throw new Error(`配置文件不存在: ${file}\n先运行: ccs init`);
  }
  return normalize(JSON.parse(fs.readFileSync(file, 'utf8')));
}

export function saveConfig(config, file = configPath()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

export function writeDefaultConfig(file = configPath(), force = false) {
  if (fs.existsSync(file) && !force) return false;
  saveConfig(DEFAULT_CONFIG, file);
  return true;
}

function numberOr(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function normalize(raw) {
  return {
    host: raw.host || DEFAULT_CONFIG.host,
    // 0 是合法值：port:0 让 OS 分配随机端口，idleTimeoutMs:0 表示禁用超时
    port: numberOr(raw.port, DEFAULT_CONFIG.port),
    upstream: {
      ...DEFAULT_CONFIG.upstream,
      ...(raw.upstream || {}),
      idleTimeoutMs: numberOr(raw.upstream?.idleTimeoutMs, DEFAULT_CONFIG.upstream.idleTimeoutMs),
      headers: { ...DEFAULT_CONFIG.upstream.headers, ...(raw.upstream?.headers || {}) },
    },
    models: {
      ...DEFAULT_CONFIG.models,
      ...(raw.models || {}),
      exact: { ...(raw.models?.exact || {}) },
    },
  };
}

export function maskKey(key) {
  if (!key) return '(未设置)';
  if (key.length <= 8) return `${key.slice(0, 2)}***`;
  return `${key.slice(0, 6)}...${key.slice(-4)}`;
}

// 支持 ccs set upstream.baseUrl、models.sonnet 这类点路径；
// models.exact.<模型名> 的模型名本身可能带点，按剩余部分整体作为键。
export function setByPath(config, dottedKey, value) {
  const parts = dottedKey.split('.').filter(Boolean);
  if (parts.length === 0) throw new Error('缺少配置键');

  if (parts[0] === 'models' && parts[1] === 'exact' && parts.length > 2) {
    config.models = config.models || {};
    config.models.exact = config.models.exact || {};
    config.models.exact[parts.slice(2).join('.')] = value;
    return normalize(config);
  }

  let node = config;
  for (const part of parts.slice(0, -1)) {
    if (!node[part] || typeof node[part] !== 'object') node[part] = {};
    node = node[part];
  }
  const last = parts[parts.length - 1];
  node[last] = last === 'port' || last === 'idleTimeoutMs' ? Number(value) : value;
  return normalize(config);
}