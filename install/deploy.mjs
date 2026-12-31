#!/usr/bin/env node
/**
 * install/deploy.mjs —— 部署云函数 + 初始化数据库
 * =========================================================
 * 前置：先跑过 install/configure.mjs（生成 .env 与 cloudbaserc.json），并已 `cloudbase login`。
 *
 * 做的事：
 *   1. 用 CloudBase CLI 把 cloudfunctions/api 部署为 HTTP 云函数，路径 /api
 *   2. 创建启用应用用到的数据库集合（尽力而为，失败会列出手工清单）
 *   3. 初始化 token 文档（tl_readtoken/ai 等，$setOnInsert 不覆盖已有值）
 *   4. 若 .env 有 MAIN_PASS_HASH，写入 auth_guard/main（同上不覆盖）
 *
 * 用法：
 *   node install/deploy.mjs            # 完整执行
 *   node install/deploy.mjs --dry-run  # 只打印要执行的命令
 *   node install/deploy.mjs --skip-data   # 只部署函数，不动数据库
 * =========================================================
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]);
  process.exit(0);
}

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'install/manifest.json'), 'utf8'));
const rcPath = path.join(ROOT, 'cloudbaserc.json');
if (!fs.existsSync(rcPath)) die('找不到 cloudbaserc.json —— 先跑 node install/configure.mjs --env-id <环境ID> --apps ...');
const rc = JSON.parse(fs.readFileSync(rcPath, 'utf8'));
const envId = rc.envId;
const fnConf = manifest.cloudbase;

const enabled = readEnabled();
const dry = !!args['dry-run'];

const cli = detectCli();
if (!cli) die('本机找不到 cloudbase CLI。请先 `npm i -g @cloudbase/cli` 或 `npx @cloudbase/cli`，并确保 `cloudbase login` 已完成。');
console.log('使用 CLI: ' + cli + '   环境: ' + envId);

/* ---------- 1. 部署云函数 ---------- */
const deployCmd = `${cli} fn deploy ${fnConf.functionName} --dir ${fnConf.functionDir} --force --httpFn --path ${fnConf.httpPath} -e ${envId}`;
console.log('\n[1/3] 部署云函数');
const dep = exec(deployCmd, 300000);
if (dep.code !== 0) {
  const dep2 = exec(`${cli} fn deploy ${fnConf.functionName} --dir ${fnConf.functionDir} --force -e ${envId}`, 300000);
  if (dep2.code !== 0) {
    console.error(dep.out.slice(-1200));
    die('云函数部署失败（上面是 CLI 输出）');
  }
  console.log('（带 --path 的部署未通过，已用普通方式部署成功；如 /api 访问路径尚未配置，请在控制台「HTTP 访问服务」补一条 /api → 函数 ' + fnConf.functionName + '）');
} else {
  console.log('云函数 ' + fnConf.functionName + ' 已部署');
}

/* ---------- 2. 数据库集合 & token ---------- */
if (!args['skip-data']) {
  console.log('\n[2/3] 初始化数据库');
  const coreColls = (manifest.cloudbase.coreCollections || []).map(c => c.name);
  const colls = new Set(coreColls);
  for (const id of enabled) {
    const app = manifest.apps.find(a => a.id === id);
    if (app) (app.collections || []).forEach(c => colls.add(c));
  }
  (manifest.cloudbase.aiTokens || []).forEach(t => colls.add(t.collection));

  const failed = [];
  for (const coll of colls) {
    const r = createCollection(coll);
    if (r.ok) console.log('  ✓ 集合 ' + coll);
    else { failed.push(coll); console.log('  · 集合 ' + coll + ' 未确认（CLI 返回非 0，可能已存在）'); }
  }
  if (failed.length) {
    console.log('  若首次部署且集合不存在，请在云开发控制台「数据库」手动创建：' + failed.join(', '));
  }

  /* token 文档：值从 .env 读取或生成并写回 .env（下次部署复用，$setOnInsert 不会覆盖云端已有值） */
  const tokens = readOrCreateTokens();
  let tokOk = 0;
  for (const t of manifest.cloudbase.aiTokens || []) {
    const val = tokens[t.envKey];
    if (!val) continue;
    const r = upsertDoc(t.collection, t.doc, t.field, val);
    if (r.ok) { tokOk++; console.log('  ✓ token ' + t.collection + '/' + t.doc); }
    else console.log('  · token ' + t.collection + '/' + t.doc + ' 未确认（可在控制台手动插入）');
  }

  /* 主密码进 auth_guard/main */
  const env = parseEnv(fs.readFileSync(path.join(ROOT, '.env'), 'utf8'));
  if (env.MAIN_PASS_HASH) {
    const r = upsertDoc('auth_guard', 'main', 'passHash', env.MAIN_PASS_HASH);
    if (r.ok) console.log('  ✓ auth_guard/main（主密码哈希）');
    else console.log('  · auth_guard/main 未确认（控制台手动插入 passHash 即可）');
  } else {
    console.log('  · .env 里没有 MAIN_PASS_HASH：主密码尚未初始化，导航页登录会失败');
  }
  if (tokOk) {
    console.log('\n  AI 只读 token（填进 AI 的提示词 / 配置）：' + tokens.AI_READ_TOKEN);
    console.log('  说明：token 已存进 .env 的 AI_READ_TOKEN；若你之前在数据库建过 token，以数据库里的为准。');
  }
} else {
  console.log('\n[2/3] 跳过数据库初始化（--skip-data）');
}

/* ---------- 3. 下一步 ---------- */
console.log('\n[3/3] 下一步');
console.log('  自检: node install/verify.mjs --api-base ' + apiBaseFromRc() + ' --password <主密码> --ai-token <AI_READ_TOKEN>');
console.log('  静态站点: 把仓库根目录（含 apps/ 与 install/）用任意静态服务器托管，打开 apps/index.html 即是导航页');

/* ========================================================= */

function readEnabled() {
  try {
    const f = path.join(ROOT, 'apps/_enabled.json');
    if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8')).enabled || [];
  } catch (e) { /* ignore */ }
  return manifest.apps.filter(a => a.default).map(a => a.id);
}

function apiBaseFromRc() {
  try {
    const f = path.join(ROOT, 'apps/_enabled.json');
    if (fs.existsSync(f)) {
      const apiBase = JSON.parse(fs.readFileSync(f, 'utf8')).apiBase;
      if (apiBase) return apiBase;
    }
  } catch (e) { /* ignore */ }
  return 'https://' + envId + '.<region>.app.tcloudbase.com' + fnConf.httpPath;
}

function detectCli() {
  for (const c of ['cloudbase', 'tcb']) {
    const r = exec(c + ' -v');
    if (r.code === 0) return c;
  }
  return '';
}

function quoteArg(s) {
  if (process.platform === 'win32') return '"' + String(s).replace(/"/g, '\\"') + '"';
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function exec(cmd, timeout) {
  if (dry) { console.log('  [dry-run] ' + cmd); return { code: 0, out: '' }; }
  const r = spawnSync(cmd, { shell: true, encoding: 'utf8', cwd: ROOT, timeout: timeout || 60000 });
  return { code: r.status == null ? -1 : r.status, out: (r.stdout || '') + (r.stderr || '') };
}

function createCollection(name) {
  const cmdJson = JSON.stringify([{
    TableName: name,
    CommandType: 'COMMAND',
    Command: JSON.stringify({ create: name })
  }]);
  const r = exec(`${cli} db nosql execute -e ${envId} --command ${quoteArg(cmdJson)} --json`);
  return { ok: r.code === 0, out: r.out };
}

function upsertDoc(coll, docId, field, value) {
  const update = JSON.stringify({
    update: coll,
    updates: [{ q: { _id: docId }, u: { $setOnInsert: { [field]: value } }, upsert: true }]
  });
  const cmdJson = JSON.stringify([{ TableName: coll, CommandType: 'UPDATE', Command: update }]);
  const r = exec(`${cli} db nosql execute -e ${envId} --command ${quoteArg(cmdJson)} --json`);
  return { ok: r.code === 0, out: r.out };
}

function readOrCreateTokens() {
  const envPath = path.join(ROOT, '.env');
  let text = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8').replace(/\r\n/g, '\n') : '';
  const env = parseEnv(text);
  const out = {};
  const map = [
    ['tl_readtoken', 'AI_READ_TOKEN'],
    ['todo_writetoken', 'TODO_WRITE_TOKEN'],
    ['th_writetoken', 'TH_WRITE_TOKEN']
  ];
  let changed = false;
  for (const [, envKey] of map) {
    let v = env[envKey];
    if (!v) {
      v = crypto.randomBytes(24).toString('hex');
      text = (text.replace(/\s*$/, '') + '\n' + envKey + '=' + v + '\n');
      changed = true;
    }
    out[envKey] = v;
  }
  if (changed && !dry) fs.writeFileSync(envPath, text, 'utf8');
  return out;
}

function parseEnv(text) {
  const o = {};
  text.split(/\r?\n/).forEach(line => {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m) o[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  });
  return o;
}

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

function die(msg) {
  console.error('✗ ' + msg);
  process.exit(1);
}
