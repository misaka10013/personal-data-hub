#!/usr/bin/env node
/**
 * install/configure.mjs —— 把仓库配置到用户自己的环境
 * =========================================================
 * 做四件事（全部是本地文件，不碰云端）：
 *   1. 把 apps/ 下所有 YOUR-ENV-ID 占位地址替换成用户的 API 地址
 *   2. 生成 .env（TOKEN_SECRET 自动随机；--password 时顺带写入 MAIN_PASS_HASH）
 *   3. 生成 cloudbaserc.json（给 CloudBase CLI 部署用，已在 .gitignore）
 *   4. 写 apps/_enabled.json（导航页据此显示勾选的应用）
 *
 * 用法：
 *   node install/configure.mjs --env-id <环境ID> --region ap-shanghai \
 *        --apps todo,learn,media --password "我的主密码"
 *   node install/configure.mjs --api-base https://xxx.app.tcloudbase.com/api --apps all
 * 参数：
 *   --env-id <id>       CloudBase 环境 ID
 *   --region <r>        环境地域，默认 ap-shanghai
 *   --api-base <url>    直接给 API 根地址（给了就不再从 env-id 推导）
 *   --apps <list>       要启用的应用/模块 id，逗号分隔；all 或不传 = manifest 里 default:true 的条目
 *   --password <pwd>    主密码：写入 .env 的 MAIN_PASS_HASH
 *   --token-secret <s>  自定义 TOKEN_SECRET（不传则随机生成）
 *   --help
 * =========================================================
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = parseArgs(process.argv.slice(2));

if (args.help) {
  console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]);
  process.exit(0);
}

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'install/manifest.json'), 'utf8'));
const region = args.region || 'ap-shanghai';
const envId = args['env-id'] || '';
const apiBase = resolveApiBase();

if (!apiBase) {
  fail('缺 API 地址：请给 --api-base <url>，或给 --env-id <环境ID> 让我按模板推导。');
}

/* ---------- 1. 启用清单 ---------- */
const allIds = manifest.apps.map(a => a.id);
const enabled = pickEnabled();
const unknown = enabled.filter(id => !allIds.includes(id));
if (unknown.length) fail('manifest 里没有这些 id：' + unknown.join(', '));

/* ---------- 2. 替换前端 API 占位 ---------- */
const replaced = replaceApiBase(apiBase);

/* ---------- 3. .env ---------- */
const envPath = path.join(ROOT, '.env');
let envText = '';
if (fs.existsSync(envPath)) {
  envText = fs.readFileSync(envPath, 'utf8').replace(/\r\n/g, '\n');
} else if (fs.existsSync(path.join(ROOT, '.env.example'))) {
  envText = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8').replace(/\r\n/g, '\n');
} else {
  envText = 'TOKEN_SECRET=\nMAIN_PASS_HASH=\n';
}
const env = parseEnv(envText);
let tokenSecret = String(args['token-secret'] || env.TOKEN_SECRET || '').trim();
if (!tokenSecret) {
  tokenSecret = crypto.randomBytes(32).toString('hex');
  envText = setEnvLine(envText, 'TOKEN_SECRET', tokenSecret);
  console.log('· 已生成随机 TOKEN_SECRET（写入 .env）');
}
if (args.password) {
  if (String(args.password).length < 8) fail('主密码至少 8 位（云函数侧 MIN_PASS_LEN 限制）');
  envText = setEnvLine(envText, 'MAIN_PASS_HASH', derivePassHash(args.password));
  console.log('· 已把主密码哈希写入 .env（MAIN_PASS_HASH）');
}
if (!env.TOKEN_SECRET || args.password) fs.writeFileSync(envPath, envText, 'utf8');

/* ---------- 4. cloudbaserc.json ---------- */
if (envId) {
  const merged = parseEnv(fs.readFileSync(envPath, 'utf8'));
  const fn = manifest.cloudbase;
  const envVariables = {};
  if (merged.TOKEN_SECRET) envVariables.TOKEN_SECRET = merged.TOKEN_SECRET;
  if (merged.MAIN_PASS_HASH) envVariables.MAIN_PASS_HASH = merged.MAIN_PASS_HASH;
  const rc = {
    $schema: 'https://static.cloudbase.net/cli/cloudbaserc.schema.json',
    envId,
    functionRoot: 'cloudfunctions',
    functions: [{
      name: fn.functionName,
      timeout: fn.timeout,
      memorySize: fn.memorySize,
      runtime: fn.runtime,
      handler: 'index.main',
      envVariables
    }]
  };
  fs.writeFileSync(path.join(ROOT, 'cloudbaserc.json'), JSON.stringify(rc, null, 2) + '\n', 'utf8');
  console.log('· 已生成 cloudbaserc.json（envId=' + envId + '，已加入 .gitignore）');
}

/* ---------- 5. apps/_enabled.json ---------- */
const enabledPath = path.join(ROOT, 'apps/_enabled.json');
const enabledDoc = {
  generatedAt: new Date().toISOString(),
  apiBase,
  enabled: enabled
};
fs.writeFileSync(enabledPath, JSON.stringify(enabledDoc, null, 2) + '\n', 'utf8');
/* 导航页在 apps/ 里，复制一份清单过去，方便 apps/ 单独托管 */
fs.writeFileSync(path.join(ROOT, 'apps/_manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

console.log('');
console.log('配置完成');
console.log('  API 地址     : ' + apiBase);
console.log('  启用的应用   : ' + (enabled.length ? enabled.join(', ') : '（无）'));
console.log('  替换占位文件 : ' + (replaced.length ? replaced.length + ' 个' : '无需替换（已是该地址）'));
console.log('  下一步       : node install/deploy.mjs     # 部署云函数 + 初始化集合');
console.log('                 node install/verify.mjs --api-base ' + apiBase + ' --password <主密码>');

/* ========================================================= */

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > -1) {
        out[a.slice(2, eq)] = a.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        out[a.slice(2)] = argv[++i];
      } else {
        out[a.slice(2)] = true;
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

function resolveApiBase() {
  if (args['api-base']) return String(args['api-base']).replace(/\/+$/, '');
  if (envId) return manifest.cloudbase.apiBaseTemplate.replace('{envId}', envId).replace('{region}', region);
  return '';
}

function pickEnabled() {
  const raw = args.apps;
  if (raw && String(raw).toLowerCase() !== 'all') {
    return String(raw).split(',').map(s => s.trim()).filter(Boolean);
  }
  return manifest.apps.filter(a => a.default).map(a => a.id);
}

function replaceApiBase(base) {
  const changed = [];
  const re = /https:\/\/YOUR-ENV-ID(?:\.[a-z0-9-]+)?\.app\.tcloudbase\.com\/api/g;
  (function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name === 'vendor' || ent.name === '.git') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { walk(full); continue; }
      if (!/\.(js|html|json)$/i.test(ent.name)) continue;
      const src = fs.readFileSync(full, 'utf8');
      re.lastIndex = 0;
      if (!re.test(src)) continue;
      fs.writeFileSync(full, src.replace(re, base), 'utf8');
      changed.push(path.relative(ROOT, full).replace(/\\/g, '/'));
    }
  })(path.join(ROOT, 'apps'));
  return changed;
}

function parseEnv(text) {
  const o = {};
  text.split(/\r?\n/).forEach(line => {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m) o[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  });
  return o;
}

function setEnvLine(text, key, val) {
  const re = new RegExp('^\\s*' + key + '\\s*=.*$', 'm');
  if (re.test(text)) return text.replace(re, key + '=' + val);
  return (text.replace(/\s*$/, '') + '\n' + key + '=' + val + '\n');
}

/** 与 cloudfunctions/api/index.js 的 derivePassHash 保持完全一致 */
function derivePassHash(pwd) {
  return crypto.pbkdf2Sync(String(pwd), 'misaka-auth-v1', 120000, 32, 'sha256').toString('hex');
}

function fail(msg) {
  console.error('✗ ' + msg);
  process.exit(1);
}
