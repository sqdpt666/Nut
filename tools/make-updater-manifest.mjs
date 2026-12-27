#!/usr/bin/env node
// 生成 Tauri updater 的 latest.json（Windows x64 / NSIS）并做发布前自检：
//   1. 发布标签、tauri.conf.json、package.json、Cargo.toml 的版本必须一致；
//   2. 必须存在带 createUpdaterArtifacts 产出的 .sig；
//   3. .sig 的 trusted comment 必须带 version:<版本>（requireSignedVersion 要求）；
//   4. .sig 使用的签名密钥 ID 必须与 tauri.conf.json 的 plugins.updater.pubkey 匹配；
//   5. 清单中的下载地址必须与 plugins.updater.endpoints 指向同一个 GitHub 仓库。
//
// 用法：
//   node tools/make-updater-manifest.mjs --repo owner/repo --tag v1.0.1 [--out latest.json]
//        [--installer path] [--bundle-dir target/release/bundle/nsis] [--notes-file path]
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fail = (message) => { console.error('make-updater-manifest: ' + message); process.exit(1); };

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i];
    if (!item.startsWith('--')) fail('无法识别的参数：' + item);
    const key = item.slice(2);
    const eq = key.indexOf('=');
    if (eq >= 0) { out[key.slice(0, eq)] = key.slice(eq + 1); continue; }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) { out[key] = true; continue; }
    out[key] = next; i++;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const config = JSON.parse(readFileSync(join(root, 'tauri.conf.json'), 'utf8'));
const version = String(config.version || '').replace(/^v/, '');
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) fail('tauri.conf.json 的 version 不是有效 SemVer：' + config.version);

// 版本号必须在三个清单里一致，否则安装包名、程序版本与更新清单会互相对不上。
const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
if (String(packageJson.version || '').replace(/^v/, '') !== version) {
  fail(`package.json 的 version(${packageJson.version}) 与 tauri.conf.json(${version}) 不一致`);
}
const cargoToml = readFileSync(join(root, 'Cargo.toml'), 'utf8');
const cargoVersion = (cargoToml.match(/\[package\][\s\S]*?^\s*version\s*=\s*"([^"]+)"/m) || [])[1];
if (cargoVersion !== version) {
  fail(`Cargo.toml [package] 的 version(${cargoVersion || '未找到'}) 与 tauri.conf.json(${version}) 不一致`);
}

const tag = String(args.tag || ('v' + version));
if (args.version && String(args.version).replace(/^v/, '') !== version) fail(`--version(${args.version}) 与 tauri.conf.json(${version}) 不一致`);
if (tag !== 'v' + version) fail(`发布标签 ${tag} 必须等于 v${version}（请先同步升级 tauri.conf.json / Cargo.toml / package.json）`);

const repo = String(args.repo || process.env.GITHUB_REPOSITORY || '');
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) fail('--repo 必须是 owner/repo（或设置 GITHUB_REPOSITORY）');

const updater = config.plugins?.updater || {};
const expectedEndpoint = `https://github.com/${repo}/releases/latest/download/latest.json`;
if (!Array.isArray(updater.endpoints) || !updater.endpoints.includes(expectedEndpoint)) {
  fail(`tauri.conf.json 的 plugins.updater.endpoints 不含 ${expectedEndpoint}，请同步更新仓库地址`);
}
const pubkey = String(updater.pubkey || '').trim();
if (!pubkey) fail('tauri.conf.json 缺少 plugins.updater.pubkey');

const bundleDir = resolve(root, String(args['bundle-dir'] || 'target/release/bundle/nsis'));
let installer = args.installer ? resolve(root, String(args.installer)) : '';
if (!installer) {
  if (!existsSync(bundleDir) || !statSync(bundleDir).isDirectory()) fail('找不到安装包目录：' + bundleDir + '（请先执行 tauri build --bundles nsis）');
  const all = readdirSync(bundleDir).filter((name) => name.endsWith(`_${version}_x64-setup.exe`));
  const ascii = all.filter((name) => /^[A-Za-z0-9._-]+$/.test(name));
  const candidates = ascii.length ? ascii : all;
  if (candidates.length !== 1) fail(`在 ${bundleDir} 中期望恰好 1 个 *_${version}_x64-setup.exe，实际 ${candidates.length} 个：${candidates.join(', ') || '无'}`);
  installer = join(bundleDir, candidates[0]);
}
if (!existsSync(installer)) fail('找不到安装包：' + installer);
const sigPath = installer + '.sig';
if (!existsSync(sigPath)) fail('找不到签名文件 ' + sigPath + '（请确认已设置 TAURI_SIGNING_PRIVATE_KEY 且 bundle.createUpdaterArtifacts 为 true）');
const signature = readFileSync(sigPath, 'utf8').trim();
if (!signature) fail('签名文件为空：' + sigPath);

// ---- 发布前自检：签名里的 version 可信注释 ----
const decodedSig = Buffer.from(signature, 'base64').toString('utf8');
const sigLines = decodedSig.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
const trusted = sigLines.find((line) => line.startsWith('trusted comment:')) || '';
const signedVersion = (trusted.match(/\tversion:([^\t]+)/) || [])[1];
if (!signedVersion) fail('签名缺少 version 可信注释：requireSignedVersion 会拒绝该更新包，请用当前 tauri CLI 重新签名构建');
if (signedVersion.replace(/^v/, '') !== version) fail(`签名版本(${signedVersion}) 与发布版本(${version}) 不一致`);

// ---- 发布前自检：签名密钥 ID 与内置公钥一致 ----
function keyIdOfPublicKey(base64) {
  const lines = Buffer.from(base64, 'base64').toString('utf8').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const keyLine = lines.find((line) => !line.startsWith('untrusted comment:'));
  if (!keyLine) return '';
  return Buffer.from(keyLine, 'base64').subarray(2, 10).toString('hex');
}
function keyIdOfSignature(encoded) {
  const lines = Buffer.from(encoded, 'base64').toString('utf8').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const sigLine = lines[1] || '';
  if (!sigLine) return '';
  return Buffer.from(sigLine, 'base64').subarray(2, 10).toString('hex');
}
const publicKeyId = keyIdOfPublicKey(pubkey);
const signatureKeyId = keyIdOfSignature(signature);
if (!publicKeyId || !signatureKeyId || publicKeyId !== signatureKeyId) {
  fail(`签名密钥 ID(${signatureKeyId || '无法解析'}) 与 tauri.conf.json 内置公钥(${publicKeyId || '无法解析'}) 不匹配，用户端会验签失败`);
}

// ---- 发布说明（纯文本，界面直接展示） ----
let notes = '';
const notesFile = args['notes-file'] ? resolve(root, String(args['notes-file'])) : join(root, 'docs', 'updater', `notes-${version}.md`);
if (existsSync(notesFile)) notes = readFileSync(notesFile, 'utf8').trim();
if (!notes && typeof args.notes === 'string') notes = args.notes.trim();
if (!notes) notes = `牢坚果 ${version} 更新。`;
const noteChars = Array.from(notes);
if (noteChars.length > 4000) notes = noteChars.slice(0, 4000).join('').trimEnd() + '\n…';

const assetName = basename(installer);
// GitHub Release 附件名会剥离非 ASCII 字符；必须上传并使用 ASCII 文件名副本，
// 否则清单里的下载地址与实际附件名不一致，客户端更新会 404。
if (!/^[A-Za-z0-9._-]+$/.test(assetName)) {
  fail(`安装包文件名必须是不含空格/特殊字符的 ASCII 名称（GitHub Release 会剥离非 ASCII 字符）：${assetName}。请用 --installer 指向 ASCII 文件名副本`);
}
const downloadUrl = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(assetName)}`;
const manifest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms: {
    'windows-x86_64': { signature, url: downloadUrl },
  },
};

const outPath = resolve(root, String(args.out || join('target/release/bundle/nsis', 'latest.json')));
writeFileSync(outPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
console.log('latest.json 已生成：' + outPath);
console.log('  version      : ' + version);
console.log('  installer    : ' + assetName);
console.log('  download url : ' + downloadUrl);
console.log('  pubkey keyId : ' + publicKeyId + ' (签名密钥匹配)');
console.log('  signed ver   : ' + signedVersion);
