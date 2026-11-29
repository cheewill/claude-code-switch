#!/usr/bin/env node
// claude-code-switch CLI：ccs <init|start|run|stop|restart|status|show|set|print-env>
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  configPath,
  loadConfig,
  maskKey,
  saveConfig,
  setByPath,
  writeDefaultConfig,
} from '../src/config.mjs';
import { startServer } from '../src/proxy.mjs';

const CLI = fileURLToPath(import.meta.url);

function stateDir() {
  return path.dirname(configPath());
}

function pidFile() {
  return path.join(stateDir(), 'ccs.pid');
}

function logFile() {
  return path.join(stateDir(), 'ccs.log');
}

function connectHost(config) {
  return config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
}

function health(config) {
  return new Promise((resolve) => {
    const req = http.get(
      {
        host: connectHost(config),
        port: config.port,
        path: '/__ccs/health',
        timeout: 1500,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (res.statusCode !== 200) return resolve(null);
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

async function waitForHealth(config, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = await health(config);
    if (info) return info;
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

async function cmdInit(args) {
  const force = args.includes('--force');
  const created = writeDefaultConfig(undefined, force);
  const file = configPath();
  console.log(created ? `已生成配置: ${file}` : `配置已存在: ${file}（加 --force 覆盖）`);
  if (created) {
    console.log('下一步:');
    console.log('  ccs set upstream.baseUrl https://你的网关/apps/anthropic');
    console.log('  ccs set upstream.apiKey sk-xxx');
    console.log('  ccs set models.sonnet deepseek-v4.1-flash-1017');
    console.log('  ccs set models.opus qwen3.8-flash');
    console.log('  ccs start');
  }
}

async function cmdRun() {
  const config = loadConfig();
  if (!config.upstream.apiKey) {
    console.warn('[ccs] 警告: upstream.apiKey 为空，将不会覆盖上游认证头');
  }
  const server = await startServer(config);
  console.log(`[ccs] 监听 http://${config.host}:${config.port}`);
  console.log(`[ccs] 上游 ${config.upstream.baseUrl}`);
  for (const tier of ['sonnet', 'opus', 'fable', 'haiku', 'default']) {
    if (config.models[tier]) console.log(`[ccs] ${tier.padEnd(7)} -> ${config.models[tier]}`);
  }
  const shutdown = () => {
    console.log('\n[ccs] 停止中...');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function cmdStart(args = []) {
  const quiet = args.includes('--quiet');
  const say = (...messages) => {
    if (!quiet) console.log(...messages);
  };
  const config = loadConfig();
  const running = await health(config);
  if (running) {
    say(`已在运行: http://${config.host}:${config.port} (pid ${running.pid})`);
    return;
  }

  fs.mkdirSync(stateDir(), { recursive: true });
  const out = fs.openSync(logFile(), 'a');
  const child = spawn(process.execPath, [CLI, 'run'], {
    detached: true,
    stdio: ['ignore', out, out],
    windowsHide: true,
    env: process.env,
  });
  child.unref();
  fs.writeFileSync(pidFile(), String(child.pid));

  const info = await waitForHealth(config);
  if (!info) {
    console.error('启动失败，最近的日志:');
    console.error(tailLog(15).trim() || '(无日志)');
    process.exitCode = 1;
    return;
  }
  say(`已启动: http://${config.host}:${config.port} (pid ${info.pid})`);
  say(`日志: ${logFile()}`);
}

async function cmdStop() {
  const config = loadConfig();
  const info = await health(config);
  if (!info) {
    // health 是唯一的进程身份来源：pid 文件可能残留旧 pid，直接 kill 有误杀复用 PID 的风险
    try {
      fs.unlinkSync(pidFile());
    } catch {
      // 忽略
    }
    console.log('未在运行');
    return;
  }

  const pid = info.pid;
  try {
    process.kill(pid);
  } catch {
    // 进程可能刚退出
  }

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (!(await health(config))) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  if (await health(config)) {
    console.error(`进程 ${pid} 未退出，请手动结束`);
    process.exitCode = 1;
    return;
  }
  try {
    fs.unlinkSync(pidFile());
  } catch {
    // 忽略
  }
  console.log(`已停止 (pid ${pid})`);
}

async function cmdStatus() {
  const config = loadConfig();
  const info = await health(config);
  if (!info) {
    console.log(`未运行（配置端口 ${config.port}，配置文件 ${configPath()}）`);
    process.exitCode = 1;
    return;
  }
  console.log(`运行中: http://${config.host}:${config.port} (pid ${info.pid}, 已运行 ${info.uptimeSeconds}s)`);
  console.log(`上游: ${info.upstream}`);
  console.log('模型映射:');
  for (const tier of ['sonnet', 'opus', 'fable', 'haiku', 'default']) {
    console.log(`  ${tier.padEnd(7)} -> ${info.models[tier] || '(未映射)'}`);
  }
}

function cmdShow() {
  const config = loadConfig();
  const printable = {
    ...config,
    upstream: {
      ...config.upstream,
      apiKey: maskKey(config.upstream.apiKey),
      headers: Object.fromEntries(
        Object.entries(config.upstream.headers || {}).map(([k, v]) => [k, maskKey(String(v))]),
      ),
    },
  };
  console.log(`配置文件: ${configPath()}`);
  console.log(JSON.stringify(printable, null, 2));
}

function cmdSet(args) {
  if (args.length < 2) {
    console.error('用法: ccs set <键> <值>   例: ccs set models.sonnet deepseek-v4.1-flash-1017');
    process.exitCode = 1;
    return;
  }
  const known = /^(host|port|upstream\.(baseUrl|apiKey|auth|idleTimeoutMs)|models\.(sonnet|opus|fable|haiku|default|exact\..+))$/;
  const [key, ...rest] = args;
  if (!known.test(key)) {
    console.error(`不认识的配置键: ${key}`);
    process.exitCode = 1;
    return;
  }
  const config = setByPath(loadConfig(), key, rest.join(' '));
  saveConfig(config);
  console.log(`已设置 ${key} = ${key.includes('apiKey') ? maskKey(config.upstream.apiKey) : rest.join(' ')}`);
  console.log('代理若在运行，执行 ccs restart 生效');
}

async function cmdPrintEnv() {
  const config = loadConfig();
  const base = `http://${connectHost(config)}:${config.port}`;
  console.log('# 在启动 Claude Code 的终端里执行（PowerShell）');
  console.log(`$env:ANTHROPIC_BASE_URL = "${base}"`);
  console.log('$env:ANTHROPIC_AUTH_TOKEN = "ccs-local"');
  console.log('');
  console.log('# Desktop 端配置：请求地址填 ' + base + '，API Key 随便填，模型映射留空即可');
}

function cmdHelp() {
  console.log(`claude-code-switch —— 本地 Anthropic 兼容代理

用法: ccs <命令>

  init [--force]        生成默认配置 (~/.claude-code-switch/config.json)
  start                 后台启动代理
  run                   前台启动（供调试/计划任务）
  stop                  停止代理
  restart               重启
  status                查看运行状态与模型映射
  show                  查看配置（API Key 打码）
  set <键> <值>         修改配置，如 ccs set models.sonnet deepseek-v4.1-flash-1017
  print-env             打印 Claude Code 需要的环境变量`);
}

function tailLog(lines) {
  try {
    return fs.readFileSync(logFile(), 'utf8').split(/\r?\n/).slice(-lines).join('\n');
  } catch {
    return '';
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const configFlag = argv.indexOf('--config');
  if (configFlag !== -1) {
    const value = argv[configFlag + 1];
    if (!value || value.startsWith('--')) {
      console.error('用法错误: --config 需要跟一个配置文件路径');
      process.exitCode = 1;
      return;
    }
    process.env.CCS_CONFIG = value;
    argv.splice(configFlag, 2);
  }

  const [command = 'help', ...args] = argv;
  const commands = {
    init: () => cmdInit(args),
    start: () => cmdStart(args),
    run: cmdRun,
    stop: cmdStop,
    restart: async () => {
      await cmdStop();
      await cmdStart();
    },
    status: cmdStatus,
    show: cmdShow,
    set: () => cmdSet(args),
    'print-env': cmdPrintEnv,
    help: cmdHelp,
    '--help': cmdHelp,
  };

  const handler = commands[command];
  if (!handler) {
    console.error(`未知命令: ${command}`);
    cmdHelp();
    process.exitCode = 1;
    return;
  }
  await handler();
}

main().catch((err) => {
  console.error(`错误: ${err.message}`);
  process.exitCode = 1;
});