#!/usr/bin/env node
/**
 * T-6.8 合并触发与完成态探针（FR-83 / §5.2 步骤 6-7 / §5.3 分片缺失时请求合并）
 *
 * 覆盖：
 * - 纯逻辑：missingChunkIndexesOf 对 CHUNK_MISSING data.missingChunkIndexes 的解析与过滤
 * - 场景 A：全部分片确认后自动触发 POST /api/uploads/:upload_id/merge（携带整体摘要与备注），
 *   成功后展示资源信息、触发 onUploaded、数据库落库且临时分片清理、审计日志可见
 * - 场景 B：合并返回 CHUNK_MISSING 与缺失索引时，前端自动补传缺失分片并重试合并成功
 * - 场景 C：合并遇到非缺片错误时给出可操作失败提示，点击「重试」仅重发合并而不重传分片
 *
 * 用法：`node scripts/probe-chunk-merge.mjs`
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import bcrypt from 'bcryptjs';
import mysql from 'mysql2/promise';
import { parse as parseYaml } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const realFetch = globalThis.fetch.bind(globalThis);
if (existsSync(join(ROOT, '.env'))) loadDotenv({ path: join(ROOT, '.env'), quiet: true });

const rawConfig = parseYaml(readFileSync(join(ROOT, 'config', 'default.yaml'), 'utf8'));
const dbDefaults = rawConfig.database;
const db = {
  host: process.env.DB_HOST || dbDefaults.host,
  port: Number(process.env.DB_PORT || dbDefaults.port),
  user: process.env.DB_USER || dbDefaults.user,
  password: process.env.DB_PASSWORD || dbDefaults.password,
  database: process.env.DB_NAME || dbDefaults.name,
};
const apiPrefix = rawConfig.server.apiPrefix || 'api';
const port = 3129;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const username = `__probe_merge_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-merge-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-merge-temp-${probeId}`);
const MB = 1024 * 1024;
const FILE_SIZE = 21 * MB;
const LAST_MODIFIED = 1760000000000;
const REMARK = '合并探针备注';

const failures = [];
function assert(cond, label) {
  if (cond) console.log(`OK  ${label}`);
  else {
    console.error(`FAIL ${label}`);
    failures.push(label);
  }
}
function cookieValue(setCookie, name) {
  if (!setCookie) return '';
  const part = setCookie.split(';')[0];
  return part.startsWith(`${name}=`) ? part.slice(name.length + 1) : '';
}
function makeContent(tag) {
  const buffer = Buffer.alloc(FILE_SIZE);
  for (let offset = 0; offset < FILE_SIZE; offset += 4096) {
    buffer.writeUInt32BE(offset >>> 0, offset);
    buffer.write(tag, offset + 8, 'ascii');
  }
  return buffer;
}
function listFiles(dir) {
  if (!existsSync(dir)) return [];
  const result = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) result.push(...listFiles(full));
    else result.push(full);
  }
  return result;
}

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: `${base}/resources`,
  pretendToBeVisual: true,
});
const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator });
globalThis.HTMLElement = window.HTMLElement;
globalThis.SVGElement = window.SVGElement;
globalThis.Element = window.Element;
globalThis.Node = window.Node;
globalThis.ShadowRoot = window.ShadowRoot || class ShadowRoot {};
globalThis.DocumentFragment = window.DocumentFragment;
globalThis.Event = window.Event;
globalThis.MouseEvent = window.MouseEvent;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.XMLHttpRequest = window.XMLHttpRequest;
globalThis.FormData = window.FormData;
globalThis.IS_REACT_ACT_ENVIRONMENT = false;
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
window.ResizeObserver = globalThis.ResizeObserver;
window.matchMedia =
  window.matchMedia ||
  ((query) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function waitFor(predicate, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await tick();
  }
  throw new Error(`等待超时：${label}`);
}
function clickButton(text) {
  const button = Array.from(document.querySelectorAll('button')).find(
    (btn) => btn.textContent?.trim() === text,
  );
  if (!button) throw new Error(`未找到按钮「${text}」`);
  button.click();
  return button;
}

const vite = await (
  await import('vite')
).createServer({
  root: resolve(ROOT, 'apps/web'),
  configFile: resolve(ROOT, 'apps/web/vite.config.ts'),
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
});

let conn;
let child;
let root;
try {
  conn = await mysql.createConnection(db);
  const hash = await bcrypt.hash(password, 8);
  await conn.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [username, username, hash],
  );
  child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      SERVER_PORT: String(port),
      STORAGE_ROOT: storageRoot,
      STORAGE_TEMP_DIR: tempRoot,
      UPLOAD_CHUNK_CONCURRENCY: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) console.error(`[server:${port}] ${text}`);
  });
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const res = await realFetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) break;
    } catch {
      // 启动中
    }
    await tick(250);
  }
  const csrfRes = await realFetch(`${base}/${apiPrefix}/auth/csrf`);
  const csrfToken = (await csrfRes.json()).data?.csrfToken ?? '';
  const csrfCookie = csrfRes.headers.get('set-cookie')?.split(';')[0] ?? '';
  const loginRes = await realFetch(`${base}/${apiPrefix}/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrfToken,
      Cookie: csrfCookie,
    },
    body: JSON.stringify({ username, password }),
  });
  const sessionName = process.env.SESSION_COOKIE_NAME || 'arkiv_session';
  const cookie = `${csrfCookie}; ${sessionName}=${encodeURIComponent(
    cookieValue(loginRes.headers.get('set-cookie'), sessionName),
  )}`;

  // ---- 纯逻辑：CHUNK_MISSING 明细解析 ----
  const { ApiError, ErrorCode } = await vite.ssrLoadModule('/src/api/client.ts');
  const { missingChunkIndexesOf } = await vite.ssrLoadModule('/src/api/chunk-upload.ts');
  assert(
    missingChunkIndexesOf(
      new ApiError(ErrorCode.CHUNK_MISSING, '缺失分片', 200, {
        missingChunkIndexes: [3, 1, 3, 0],
      }),
    )?.join(',') === '0,1,3',
    '纯逻辑：CHUNK_MISSING 明细解析为升序去重的缺失索引',
  );
  assert(
    missingChunkIndexesOf(new ApiError(ErrorCode.CHUNK_MISSING, '缺失分片', 200, {}))?.length === 0,
    '纯逻辑：CHUNK_MISSING 无明细返回空数组',
  );
  assert(
    missingChunkIndexesOf(
      new ApiError(ErrorCode.BAD_REQUEST, '参数错误', 200, {
        missingChunkIndexes: [1],
      }),
    ) === null,
    '纯逻辑：非 CHUNK_MISSING 错误返回 null',
  );

  let deleteChunkOnFirstMerge = false;
  let firstMergeDeletedIndex = -1;
  let failNextMerge = false;
  const chunkRequests = [];
  const mergeRequests = [];
  const uploadedResults = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input);
    if (!url.startsWith('/api/')) return realFetch(input, init);
    if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const headers = new Headers(init.headers);
    headers.set('Cookie', cookie);
    if (csrfToken) headers.set('X-CSRF-Token', csrfToken);
    if (url.includes('/chunks?')) {
      chunkRequests.push(Number(new URL(`${base}${url}`).searchParams.get('index')));
    }
    if (url.includes('/merge')) {
      const body = JSON.parse(String(init.body ?? '{}'));
      mergeRequests.push({ url, body });
      if (failNextMerge) {
        failNextMerge = false;
        return new Response(
          JSON.stringify({ code: 500, message: '服务器内部错误，请稍后重试', data: null }),
          { status: 500, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (deleteChunkOnFirstMerge) {
        deleteChunkOnFirstMerge = false;
        const uploadId = decodeURIComponent(url.split('/merge')[0].split('/').pop());
        firstMergeDeletedIndex = 2;
        unlinkSync(join(tempRoot, uploadId, String(firstMergeDeletedIndex)));
      }
    }
    return realFetch(`${base}${url}`, { ...init, headers });
  };

  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { MemoryRouter } = await import('react-router-dom');
  const { AuthProvider } = await vite.ssrLoadModule('/src/context/AuthContext.tsx');
  const { UploadConfigProvider } = await vite.ssrLoadModule('/src/context/UploadConfigContext.tsx');
  const { default: UploadPanel } = await vite.ssrLoadModule(
    '/src/components/upload/UploadPanel.tsx',
  );
  function mountPanel() {
    root = createRoot(document.getElementById('root'));
    root.render(
      React.createElement(
        MemoryRouter,
        { initialEntries: ['/resources'] },
        React.createElement(
          AuthProvider,
          null,
          React.createElement(
            UploadConfigProvider,
            null,
            React.createElement(UploadPanel, {
              onUploaded: (result) => uploadedResults.push(result),
            }),
          ),
        ),
      ),
    );
  }
  mountPanel();
  await waitFor(
    () => Boolean(document.querySelector('[data-testid="upload-input"]')),
    '上传面板配置加载完成',
  );
  const panelText = () => document.getElementById('root').textContent ?? '';
  function setRemark(value) {
    const textarea = document.querySelector('textarea');
    if (!textarea) throw new Error('未找到备注输入框');
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    ).set;
    setter.call(textarea, value);
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }));
  }
  function selectFile(tag, prefix) {
    const name = `${prefix}-merge.pdf`;
    const file = new window.File([makeContent(tag)], name, {
      type: 'application/pdf',
      lastModified: LAST_MODIFIED,
    });
    const input = document.querySelector('[data-testid="upload-input"]');
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    input.dispatchEvent(new window.Event('change', { bubbles: true }));
    return { name, content: makeContent(tag) };
  }

  // ---- 场景 A：正常全部分片上传后自动合并 ----
  chunkRequests.length = 0;
  mergeRequests.length = 0;
  uploadedResults.length = 0;
  setRemark(REMARK);
  const aFile = selectFile('merge-a-', 'T-6.8-A');
  await waitFor(() => panelText().includes('上传成功（分片合并）'), '场景 A 合并完成');
  assert(mergeRequests.length === 1, '场景 A：全部分片确认后自动发起一次合并请求');
  const aMerge = mergeRequests[0];
  assert(
    /^[0-9a-f]{64}$/.test(aMerge.body.fileHash) && aMerge.body.remark === REMARK,
    '场景 A：合并请求携带整体 SHA-256 摘要与备注',
  );
  assert(
    aMerge.body.uploadId === decodeURIComponent(aMerge.url.split('/merge')[0].split('/').pop()),
    '场景 A：合并请求体 uploadId 与路径一致',
  );
  assert(
    uploadedResults.length === 1 && uploadedResults[0].originalName === aFile.name,
    '场景 A：onUploaded 回调携带资源信息',
  );
  const [[aResource]] = await conn.query(
    'SELECT id, original_name, remark, size, content_hash, relative_path FROM resources WHERE uploader_id = ?',
    [username],
  );
  assert(
    aResource &&
      aResource.original_name === aFile.name &&
      aResource.remark === REMARK &&
      Number(aResource.size) === FILE_SIZE &&
      aResource.content_hash === aMerge.body.fileHash,
    '场景 A：资源记录、备注、大小与整体摘要一致',
  );
  const aStored = readFileSync(join(storageRoot, aResource.relative_path));
  assert(
    createHash('sha256').update(aStored).digest('hex') === aMerge.body.fileHash &&
      aStored.equals(aFile.content),
    '场景 A：合并后的文件内容与源文件逐字节一致',
  );
  const [[aTask]] = await conn.query('SELECT status, lock_at FROM upload_tasks WHERE id = ?', [
    aMerge.body.uploadId,
  ]);
  const [[aChunkCount]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ?',
    [aMerge.body.uploadId],
  );
  assert(
    aTask?.status === 'COMPLETED' && aTask.lock_at === null && Number(aChunkCount.n) === 0,
    '场景 A：任务状态 COMPLETED、合并锁释放且分片登记清空',
  );
  assert(
    listFiles(join(tempRoot, aMerge.body.uploadId)).length === 0,
    '场景 A：合并成功后临时分片目录无残留',
  );
  const [[aAudit]] = await conn.query(
    "SELECT COUNT(*) AS n FROM audit_logs WHERE user_id = ? AND action = 'UPLOAD_COMPLETE'",
    [username],
  );
  assert(Number(aAudit.n) === 1, '场景 A：写入 UPLOAD_COMPLETE 操作日志');

  // ---- 场景 B：合并返回 CHUNK_MISSING 自动补传后重试 ----
  root.unmount();
  mountPanel();
  await waitFor(
    () => Boolean(document.querySelector('[data-testid="upload-input"]')),
    '场景 B 上传面板重新挂载',
  );
  chunkRequests.length = 0;
  mergeRequests.length = 0;
  uploadedResults.length = 0;
  firstMergeDeletedIndex = -1;
  deleteChunkOnFirstMerge = true;
  const bFile = selectFile('merge-b-', 'T-6.8-B');
  await waitFor(() => panelText().includes('上传成功（分片合并）'), '场景 B 补传后合并完成');
  assert(mergeRequests.length === 2, '场景 B：首次合并返回缺失索引后自动重试合并');
  assert(firstMergeDeletedIndex === 2, '场景 B：探针成功模拟磁盘分片 2 丢失');
  const bMerge = mergeRequests[1];
  assert(
    chunkRequests.slice(5).includes(firstMergeDeletedIndex) && chunkRequests.length <= 6,
    `场景 B：仅自动补传缺失分片 ${firstMergeDeletedIndex}（实际分片请求 ${chunkRequests.join(',')}）`,
  );
  assert(
    uploadedResults.length === 1 && uploadedResults[0].originalName === bFile.name,
    '场景 B：补传合并成功后触发 onUploaded',
  );
  const [[bResource]] = await conn.query(
    'SELECT content_hash, relative_path FROM resources WHERE uploader_id = ? AND original_name = ?',
    [username, bFile.name],
  );
  const bContentSha = createHash('sha256').update(bFile.content).digest('hex');
  const bDiskSha = bResource
    ? createHash('sha256')
        .update(readFileSync(join(storageRoot, bResource.relative_path)))
        .digest('hex')
    : '';
  assert(
    bResource &&
      bDiskSha === bContentSha &&
      bResource.content_hash === bMerge.body.fileHash &&
      bMerge.body.fileHash === bContentSha,
    `场景 B：自动补传后的合并文件字节与摘要完全一致（disk=${bDiskSha.slice(0, 8)} db=${bResource?.content_hash?.slice(0, 8)} expect=${bContentSha.slice(0, 8)}）`,
  );

  // ---- 场景 C：合并非缺片错误 → 失败提示 → 点击「重试」仅重发合并 ----
  root.unmount();
  mountPanel();
  await waitFor(
    () => Boolean(document.querySelector('[data-testid="upload-input"]')),
    '场景 C 上传面板重新挂载',
  );
  chunkRequests.length = 0;
  mergeRequests.length = 0;
  uploadedResults.length = 0;
  failNextMerge = true;
  selectFile('merge-c-', 'T-6.8-C');
  await waitFor(() => panelText().includes('合并失败'), '场景 C 合并失败提示');
  assert(
    panelText().includes('合并失败') && panelText().includes('重试'),
    '场景 C：合并失败给出可操作提示与「重试」按钮',
  );
  const chunksBeforeRetry = chunkRequests.length;
  const mergesBeforeRetry = mergeRequests.length;
  assert(mergesBeforeRetry === 1, '场景 C：首次合并失败');
  clickButton('重试');
  await waitFor(() => panelText().includes('上传成功（分片合并）'), '场景 C 重试合并完成');
  assert(
    chunkRequests.length === chunksBeforeRetry && mergeRequests.length === mergesBeforeRetry + 1,
    '场景 C：点击「重试」仅重发合并，不重传已成功分片',
  );
  assert(uploadedResults.length === 1, '场景 C：重试成功后回调 onUploaded');
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  failures.push('探针执行异常');
} finally {
  if (root) root.unmount();
  await vite.close().catch(() => {});
  dom.window.close();
  if (child && !child.killed) child.kill('SIGTERM');
  if (conn) await conn.end().catch(() => {});
  for (const target of [storageRoot, tempRoot]) {
    try {
      rmSync(target, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
  }
  const cleanup = await mysql.createConnection(db).catch(() => null);
  if (cleanup) {
    await cleanup
      .query(
        'DELETE FROM upload_chunks WHERE upload_id IN (SELECT id FROM upload_tasks WHERE uploader_id LIKE ?)',
        [`__probe_merge_%`],
      )
      .catch(() => {});
    await cleanup
      .query('DELETE FROM upload_tasks WHERE uploader_id LIKE ?', [`__probe_merge_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM resources WHERE uploader_id LIKE ?', [`__probe_merge_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM audit_logs WHERE user_id LIKE ? OR actor LIKE ?', [
        `__probe_merge_%`,
        `__probe_merge_%`,
      ])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM sessions WHERE user_id LIKE ?', [`__probe_merge_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM users WHERE username LIKE ?', [`__probe_merge_%`])
      .catch(() => {});
    await cleanup.end().catch(() => {});
  }
}

if (failures.length) {
  console.error(
    `\nT-6.8 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-6.8 合并触发与完成态探针全部通过。');
