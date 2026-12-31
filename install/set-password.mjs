#!/usr/bin/env node
/**
 * install/set-password.mjs —— 生成主密码的 PBKDF2 哈希
 * =========================================================
 * 与 cloudfunctions/api/index.js 的 derivePassHash 同参数：
 *   password + 'misaka-auth-v1' → PBKDF2-SHA256 / 120000 次 / 32 字节 → hex
 *
 * 用法：
 *   node install/set-password.mjs --password "我的主密码"
 *   node install/set-password.mjs --password "我的主密码" --write-env
 *   node install/set-password.mjs --generate              # 随机生成 16 位密码并打印
 *
 * 说明：这是「初始引导」。云函数上线、首次登录成功之前，密码以
 *       数据库 auth_guard/main（字段 passHash）为准；没有该文档时才回落到 .env 的 MAIN_PASS_HASH。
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

let pwd = args.password ? String(args.password) : '';
if (args.generate) {
  pwd = crypto.randomBytes(12).toString('base64').replace(/[+/=]/g, '').slice(0, 16);
  console.log('随机主密码: ' + pwd);
}
if (!pwd) {
  console.error('✗ 缺 --password <密码>（或 --generate 随机生成）');
  process.exit(1);
}
if (pwd.length < 8) {
  console.error('✗ 主密码至少 8 位（云函数侧 MIN_PASS_LEN 限制）');
  process.exit(1);
}

const hash = derivePassHash(pwd);
console.log('MAIN_PASS_HASH=' + hash);

if (args['write-env']) {
  const envPath = path.join(ROOT, '.env');
  let text = fs.existsSync(envPath)
    ? fs.readFileSync(envPath, 'utf8').replace(/\r\n/g, '\n')
    : (fs.existsSync(path.join(ROOT, '.env.example')) ? fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8').replace(/\r\n/g, '\n') : 'TOKEN_SECRET=\nMAIN_PASS_HASH=\n');
  const re = /^\s*MAIN_PASS_HASH\s*=.*$/m;
  text = re.test(text) ? text.replace(re, 'MAIN_PASS_HASH=' + hash) : (text.replace(/\s*$/, '') + '\nMAIN_PASS_HASH=' + hash + '\n');
  fs.writeFileSync(envPath, text, 'utf8');
  console.log('· 已写入 .env');
}

console.log('');
console.log('这个哈希可以放到两处（任选其一）：');
console.log('  1) 云函数环境变量 MAIN_PASS_HASH（configure.mjs 已支持 --password 自动写 .env / cloudbaserc.json）');
console.log('  2) 数据库 auth_guard 集合 main 文档的 passHash 字段（上线后以它为准）');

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

function derivePassHash(p) {
  return crypto.pbkdf2Sync(String(p), 'misaka-auth-v1', 120000, 32, 'sha256').toString('hex');
}
