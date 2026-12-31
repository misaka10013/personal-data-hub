#!/usr/bin/env node
/**
 * install/verify.mjs —— 部署后自检
 * =========================================================
 * 只用 HTTP 打部署好的云函数，不依赖任何 SDK。
 *
 * 用法：
 *   node install/verify.mjs --api-base https://<envId>.<region>.app.tcloudbase.com/api
 *   node install/verify.mjs --api-base ... --password "<主密码>"        # 登录测试
 *   node install/verify.mjs --api-base ... --ai-token "<只读token>"    # /ai 数据目录测试
 *
 * 检查项：
 *   1. /health 可达且返回 ok
 *   2. configured.tokenSecret（TOKEN_SECRET 已配）
 *   3. configured.password（主密码已初始化）
 *   4. 登录 → /auth/ping（给了 --password 时）
 *   5. /ai 数据目录（给了 --ai-token 时）
 * =========================================================
 */
const args = parseArgs(process.argv.slice(2));
if (args.help || !args['api-base']) {
  console.log((args.help ? '' : '✗ 缺 --api-base <url>\n\n') + '用法: node install/verify.mjs --api-base <url> [--password <pwd>] [--ai-token <token>]');
  process.exit(args.help ? 0 : 1);
}

const BASE = String(args['api-base']).replace(/\/+$/, '');
const results = [];

const c = {
  green: s => '\x1b[32m' + s + '\x1b[0m',
  red: s => '\x1b[31m' + s + '\x1b[0m',
  dim: s => '\x1b[2m' + s + '\x1b[0m'
};

async function req(method, p, opt = {}) {
  const url = BASE + p;
  const headers = Object.assign({ Accept: 'application/json' }, opt.headers || {});
  if (opt.token) headers.Authorization = 'Bearer ' + opt.token;
  if (opt.body) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, {
    method,
    headers,
    body: opt.body ? JSON.stringify(opt.body) : undefined,
    signal: AbortSignal.timeout(15000)
  });
  let text = '';
  try { text = await res.text(); } catch (e) { /* ignore */ }
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* ignore */ }
  return { status: res.status, text, json };
}

function record(name, pass, detail, hint) {
  results.push({ name, pass });
  console.log((pass ? c.green('✓') : c.red('✗')) + ' ' + name + (detail ? c.dim('  ' + detail) : ''));
  if (!pass && hint) console.log('  ' + c.dim('→ ' + hint));
}

async function main() {
  /* 1. /health */
  let health;
  try {
    health = await req('GET', '/health');
  } catch (e) {
    record('GET /health', false, e.message, '确认 apiBase 地址、CloudBase HTTP 访问路径 /api 是否已配置，函数是否已部署');
    return;
  }
  if (health.status !== 200) {
    record('GET /health', false, 'HTTP ' + health.status + ' ' + health.text.slice(0, 120),
      '非 200：HTTP 访问服务未指向函数 / 函数入口不是 index.main / 网关路径不是 /api');
    return;
  }
  const h = health.json || {};
  record('GET /health', h.ok !== false, h.service ? 'service=' + h.service + ' version=' + h.version : '', '健康检查返回异常');
  record('configured.tokenSecret', !!(h.configured && h.configured.tokenSecret),
    h.configured ? '' : '响应里没有 configured 字段',
    '云函数环境变量缺 TOKEN_SECRET —— 跑 configure.mjs 后重新 deploy');
  record('configured.password', !!(h.configured && h.configured.password),
    h.configured && h.configured.passwordFromDb ? '（来自 auth_guard/main）' : '',
    '主密码还没初始化 —— node install/set-password.mjs --password ... 后重跑 deploy.mjs，或把哈希写进 auth_guard/main');

  /* 2. 登录 → /auth/ping */
  let token = '';
  if (args.password) {
    try {
      const login = await req('POST', '/auth/login', { body: { password: String(args.password) } });
      if (login.status === 200 && login.json && login.json.token) {
        token = login.json.token;
        record('POST /auth/login', true, '拿到 token');
      } else {
        record('POST /auth/login', false, 'HTTP ' + login.status + ' ' + (login.json && login.json.msg || login.text.slice(0, 100)),
          '密码不对 / 主密码未初始化（configured.password=false） / 被锁定');
      }
    } catch (e) {
      record('POST /auth/login', false, e.message);
    }
  }
  if (token) {
    try {
      const ping = await req('GET', '/auth/ping', { token });
      record('GET /auth/ping', ping.status === 200 && ping.json && ping.json.valid === true, '',
        'token 校验失败：TOKEN_SECRET 是否在部署后被改过');
    } catch (e) {
      record('GET /auth/ping', false, e.message);
    }
  }

  /* 3. /ai 数据目录 */
  if (args['ai-token']) {
    try {
      const ai = await req('GET', '/ai?token=' + encodeURIComponent(String(args['ai-token'])));
      const good = ai.status === 200 && ai.text.length > 50;
      record('GET /ai', good, 'HTTP ' + ai.status + ' ' + ai.text.length + ' bytes',
        '只读 token 不对：检查 tl_readtoken/ai 文档的 token 字段');
    } catch (e) {
      record('GET /ai', false, e.message);
    }
  }

  /* 结果汇总在 finish() */
}

function finish() {
  const failed = results.filter(r => !r.pass).length;
  console.log('');
  console.log(failed === 0
    ? c.green('全部通过 ') + '(' + results.length + ' 项)'
    : c.red('有 ' + failed + ' 项未通过 ') + '(' + results.length + ' 项)');
  process.exitCode = failed === 0 ? 0 : 1;
}

main().then(finish).catch(e => {
  console.error('verify 异常: ' + e.message);
  finish();
});

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > -1) out[a.slice(2, eq)] = a.slice(eq + 1);
    else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) out[a.slice(2)] = argv[++i];
    else out[a.slice(2)] = true;
  }
  return out;
}
