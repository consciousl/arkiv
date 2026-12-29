#!/usr/bin/env node
/**
 * T-3.7 超管子管理员管理接口端到端探针（FR-05 / P06 / 附录 D）
 *
 * 覆盖：未登录 401、子管理员越权 403（五个接口）、分页/筛选、账号唯一校验、
 * 初始密码/改密标记、停用即失效已有会话与禁止登录、启用恢复、重置密码与旧会话失效、
 * 禁止操作自己、三类操作日志与明文密码不落库；v1.1 增量覆盖超管删除子管理员：
 * 删除空账号立即失效且可同名重建、有资源/上传任务时 409 提示数量并须 force=true 强制删除
 * （同步清理资源行与物理文件、上传任务与临时目录）、历史操作日志保留并脱钩用户 id、
 * 不能删除自己或超级管理员账号、非法 force 参数 400。
 * 探针账号统一 __probe_admin_users_ / __probe_sub_ / __probe_created_ / __probe_del_ 前缀并自动清理。
 *
 * 用法：后端启动后 `node scripts/probe-admin-users.mjs`
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import bcrypt from 'bcryptjs';
import mysql from 'mysql2/promise';
import { parse as parseYaml } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const envPath = join(ROOT, '.env');
if (existsSync(envPath)) loadDotenv({ path: envPath, quiet: true });

const defaults = parseYaml(readFileSync(join(ROOT, 'config', 'default.yaml'), 'utf8'));
const db = {
  host: process.env.DB_HOST || defaults.database.host,
  port: Number(process.env.DB_PORT || defaults.database.port),
  name: process.env.DB_NAME || defaults.database.name,
  user: process.env.DB_USER || defaults.database.user,
  password: process.env.DB_PASSWORD || defaults.database.password,
};
const baseUrl = `http://${process.env.SERVER_HOST || '127.0.0.1'}:${process.env.SERVER_PORT || 3000}`;
const apiPrefix = process.env.API_PREFIX || defaults.server?.apiPrefix || 'api';
const cookieName =
  process.env.SESSION_COOKIE_NAME || defaults.session?.cookieName || 'arkiv_session';
const rounds = Number(process.env.PASSWORD_HASH_ROUNDS || 12);

const suffix = `${Date.now()}_${process.pid}`;
const superUser = `__probe_admin_users_${suffix}`;
const subUser = `__probe_sub_${suffix}`;
const createdUser = `__probe_created_${suffix}`;
const deleteUser = `__probe_del_${suffix}`;
const deleteRichUser = `__probe_delrich_${suffix}`;
const super2User = `__probe_super2_${suffix}`;
const password = 'ProbeAdmin#2026';
const storageRoot = resolve(
  ROOT,
  process.env.STORAGE_ROOT || defaults.storage?.root || './storage',
);
const tempRoot = resolve(
  ROOT,
  process.env.STORAGE_TEMP_DIR || defaults.storage?.tempDir || './temp',
);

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

async function call(path, { method = 'GET', body, csrfToken, cookies = [] } = {}) {
  const res = await fetch(`${baseUrl}/${apiPrefix}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
      ...(cookies.length ? { Cookie: cookies.join('; ') } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json(), setCookie: res.headers.get('set-cookie') };
}

async function cleanup(conn, users) {
  const placeholders = users.map(() => '?').join(', ');
  await conn
    .query(`SELECT relative_path FROM resources WHERE uploader_id IN (${placeholders})`, users)
    .then(([rows]) => {
      for (const row of rows) {
        try {
          unlinkSync(resolve(storageRoot, row.relative_path));
        } catch {
          // 文件已清理或不存在
        }
      }
    })
    .catch(() => {});
  await conn
    .query(`SELECT id FROM upload_tasks WHERE uploader_id IN (${placeholders})`, users)
    .then(([rows]) => {
      for (const row of rows) {
        try {
          rmSync(resolve(tempRoot, row.id), { recursive: true, force: true });
        } catch {
          // 临时目录已清理或不存在
        }
      }
    })
    .catch(() => {});
  await conn
    .execute(
      `DELETE FROM upload_chunks WHERE upload_id IN (SELECT id FROM upload_tasks WHERE uploader_id IN (${placeholders}))`,
      users,
    )
    .catch(() => {});
  await conn
    .execute(`DELETE FROM upload_tasks WHERE uploader_id IN (${placeholders})`, users)
    .catch(() => {});
  await conn.execute(`DELETE FROM resources WHERE uploader_id IN (${placeholders})`, users);
  await conn.execute(
    `DELETE FROM audit_logs WHERE user_id IN (${placeholders}) OR actor LIKE ? OR actor LIKE ? OR actor LIKE ?`,
    [...users, '__probe_admin_users_%', '__probe_sub_%', '__probe_del%'],
  );
  await conn.execute(`DELETE FROM sessions WHERE user_id IN (${placeholders})`, users);
  await conn.execute(`DELETE FROM users WHERE id IN (${placeholders})`, users);
}

let connection;
try {
  connection = await mysql.createConnection({
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database: db.name,
    connectTimeout: 5000,
    allowPublicKeyRetrieval: true,
  });

  // 幂等：清理上次可能残留的同名探针数据
  await cleanup(connection, [
    superUser,
    subUser,
    createdUser,
    deleteUser,
    deleteRichUser,
    super2User,
  ]);

  const hash = await bcrypt.hash(password, rounds);
  for (const [id, role] of [
    [superUser, 'SUPER_ADMIN'],
    [subUser, 'SUB_ADMIN'],
    [deleteUser, 'SUB_ADMIN'],
    [deleteRichUser, 'SUB_ADMIN'],
    [super2User, 'SUPER_ADMIN'],
  ]) {
    await connection.execute(
      'INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [id, id, hash, role, 'ACTIVE', 0, new Date()],
    );
  }

  const csrfRes = await call('/auth/csrf');
  const csrfToken = csrfRes.body?.data?.csrfToken;
  const csrfCookie = (csrfRes.setCookie || '').split(';')[0];

  const login = async (username) => {
    const res = await call('/auth/login', {
      method: 'POST',
      body: { username, password },
      csrfToken,
      cookies: [csrfCookie],
    });
    return `${cookieName}=${encodeURIComponent(cookieValue(res.setCookie, cookieName))}`;
  };
  const superCookie = await login(superUser);
  const subCookie = await login(subUser);

  // 1. 未登录 401
  const anonymous = await call('/admin/users');
  assert(anonymous.status === 401, '未登录访问 /admin/users 返回 401');

  // 2. 子管理员越权 403（五个接口）
  const forbids = [
    await call('/admin/users', { cookies: [subCookie] }),
    await call('/admin/users', {
      method: 'POST',
      body: { username: createdUser },
      csrfToken,
      cookies: [csrfCookie, subCookie],
    }),
    await call(`/admin/users/${superUser}/status`, {
      method: 'PATCH',
      body: { status: 'DISABLED' },
      csrfToken,
      cookies: [csrfCookie, subCookie],
    }),
    await call(`/admin/users/${superUser}/reset-password`, {
      method: 'POST',
      csrfToken,
      cookies: [csrfCookie, subCookie],
    }),
    await call(`/admin/users/${superUser}`, {
      method: 'DELETE',
      csrfToken,
      cookies: [csrfCookie, subCookie],
    }),
  ];
  assert(
    forbids.every((r) => r.status === 403 && r.body.code === 403),
    `子管理员调用五个管理接口均 403（实际 ${forbids.map((r) => r.status).join('/')}）`,
  );

  // 3. 列表分页与筛选
  const list = await call('/admin/users?page=1&pageSize=5', { cookies: [superCookie] });
  assert(
    list.status === 200 &&
      list.body.code === 0 &&
      list.body.data.page === 1 &&
      list.body.data.pageSize === 5 &&
      Array.isArray(list.body.data.items) &&
      list.body.data.items.length <= 5 &&
      typeof list.body.data.total === 'number',
    '超管列表分页返回 items/total/page/pageSize',
  );
  const filtered = await call(
    `/admin/users?keyword=${encodeURIComponent(superUser)}&status=ACTIVE`,
    {
      cookies: [superCookie],
    },
  );
  assert(
    filtered.status === 200 &&
      filtered.body.data.total === 1 &&
      filtered.body.data.items[0]?.username === superUser,
    'keyword 与 status 筛选生效',
  );

  // 4. 创建校验
  const badName = await call('/admin/users', {
    method: 'POST',
    body: { username: 'bad name!' },
    csrfToken,
    cookies: [csrfCookie, superCookie],
  });
  const weakPwd = await call('/admin/users', {
    method: 'POST',
    body: { username: createdUser, initialPassword: 'weak' },
    csrfToken,
    cookies: [csrfCookie, superCookie],
  });
  assert(badName.status === 400 && weakPwd.status === 400, '非法账号名与弱初始密码被拒');

  // 5. 创建成功
  const created = await call('/admin/users', {
    method: 'POST',
    body: { username: createdUser },
    csrfToken,
    cookies: [csrfCookie, superCookie],
  });
  const initialPassword = created.body?.data?.initialPassword;
  assert(
    created.status === 201 &&
      created.body.code === 0 &&
      created.body.data?.user?.username === createdUser &&
      created.body.data?.user?.role === 'SUB_ADMIN' &&
      created.body.data?.user?.mustChangePassword === true &&
      typeof initialPassword === 'string' &&
      initialPassword.length >= 12,
    '创建子管理员返回合规随机初始密码与 mustChangePassword=true',
  );

  const duplicate = await call('/admin/users', {
    method: 'POST',
    body: { username: createdUser },
    csrfToken,
    cookies: [csrfCookie, superCookie],
  });
  assert(duplicate.status === 409, '重复账号返回 409');

  const createdLogin = await call('/auth/login', {
    method: 'POST',
    body: { username: createdUser, password: initialPassword },
    csrfToken,
    cookies: [csrfCookie],
  });
  const createdCookie = cookieValue(createdLogin.setCookie, cookieName);
  const createdMe = await call('/auth/me', {
    cookies: [`${cookieName}=${encodeURIComponent(createdCookie)}`],
  });
  assert(
    createdLogin.status === 200 && createdMe.body?.data?.user?.mustChangePassword === true,
    '初始密码可登录且 /auth/me 返回需改密标记',
  );

  // 6. 停用：禁止操作自己；停用后会话立即失效且不能登录
  const selfDisable = await call(`/admin/users/${superUser}/status`, {
    method: 'PATCH',
    body: { status: 'DISABLED' },
    csrfToken,
    cookies: [csrfCookie, superCookie],
  });
  assert(selfDisable.status === 400, '禁止停用当前登录账号');
  const disable = await call(`/admin/users/${createdUser}/status`, {
    method: 'PATCH',
    body: { status: 'DISABLED' },
    csrfToken,
    cookies: [csrfCookie, superCookie],
  });
  assert(disable.status === 200 && disable.body.data?.status === 'DISABLED', '停用子管理员成功');
  const disabledMe = await call('/auth/me', {
    cookies: [`${cookieName}=${encodeURIComponent(createdCookie)}`],
  });
  const disabledLogin = await call('/auth/login', {
    method: 'POST',
    body: { username: createdUser, password: initialPassword },
    csrfToken,
    cookies: [csrfCookie],
  });
  assert(
    disabledMe.status === 401 && disabledLogin.status === 401,
    '停用后已有会话立即 401 且无法登录',
  );

  const enable = await call(`/admin/users/${createdUser}/status`, {
    method: 'PATCH',
    body: { status: 'ACTIVE' },
    csrfToken,
    cookies: [csrfCookie, superCookie],
  });
  assert(enable.status === 200 && enable.body.data?.status === 'ACTIVE', '启用子管理员成功');

  // 7. 重置密码：禁止重置自己；重置后旧会话失效、旧密码不可用、新密码可登录且需改密
  const relogin = await call('/auth/login', {
    method: 'POST',
    body: { username: createdUser, password: initialPassword },
    csrfToken,
    cookies: [csrfCookie],
  });
  const beforeResetCookie = cookieValue(relogin.setCookie, cookieName);
  const selfReset = await call(`/admin/users/${superUser}/reset-password`, {
    method: 'POST',
    csrfToken,
    cookies: [csrfCookie, superCookie],
  });
  assert(selfReset.status === 400, '禁止重置当前登录账号密码');

  const reset = await call(`/admin/users/${createdUser}/reset-password`, {
    method: 'POST',
    csrfToken,
    cookies: [csrfCookie, superCookie],
  });
  const resetPassword = reset.body?.data?.initialPassword;
  assert(
    reset.status === 200 &&
      reset.body.code === 0 &&
      reset.body.data?.user?.mustChangePassword === true &&
      typeof resetPassword === 'string' &&
      resetPassword.length >= 12 &&
      resetPassword !== initialPassword,
    '重置密码生成新的合规初始密码并置改密标记',
  );
  const afterResetMe = await call('/auth/me', {
    cookies: [`${cookieName}=${encodeURIComponent(beforeResetCookie)}`],
  });
  const loginOldPwd = await call('/auth/login', {
    method: 'POST',
    body: { username: createdUser, password: initialPassword },
    csrfToken,
    cookies: [csrfCookie],
  });
  const loginNewPwd = await call('/auth/login', {
    method: 'POST',
    body: { username: createdUser, password: resetPassword },
    csrfToken,
    cookies: [csrfCookie],
  });
  assert(
    afterResetMe.status === 401 && loginOldPwd.status === 401 && loginNewPwd.status === 200,
    '重置后旧会话失效、旧密码不可用、新密码可登录',
  );

  // 7.5 删除子管理员：权限边界与空账号删除
  const anonDelete = await call(`/admin/users/${deleteUser}`, {
    method: 'DELETE',
    csrfToken,
    cookies: [csrfCookie],
  });
  const selfDelete = await call(`/admin/users/${superUser}`, {
    method: 'DELETE',
    csrfToken,
    cookies: [csrfCookie, superCookie],
  });
  const superDelete = await call(`/admin/users/${super2User}`, {
    method: 'DELETE',
    csrfToken,
    cookies: [csrfCookie, superCookie],
  });
  const missingDelete = await call(`/admin/users/__probe_missing_${suffix}`, {
    method: 'DELETE',
    csrfToken,
    cookies: [csrfCookie, superCookie],
  });
  const badForce = await call(`/admin/users/${deleteUser}?force=maybe`, {
    method: 'DELETE',
    csrfToken,
    cookies: [csrfCookie, superCookie],
  });
  assert(
    anonDelete.status === 401 &&
      selfDelete.status === 400 &&
      superDelete.status === 403 &&
      missingDelete.status === 404 &&
      badForce.status === 400,
    `删除权限与参数校验：匿名 ${anonDelete.status}、删自己 ${selfDelete.status}、删超管 ${superDelete.status}、不存在 ${missingDelete.status}、非法 force ${badForce.status}`,
  );
  const deleteCookie = await login(deleteUser);
  const deleteEmpty = await call(`/admin/users/${deleteUser}`, {
    method: 'DELETE',
    csrfToken,
    cookies: [csrfCookie, superCookie],
  });
  const [deletedRows] = await connection.query('SELECT COUNT(*) AS c FROM users WHERE id = ?', [
    deleteUser,
  ]);
  const deletedOldSession = await call('/auth/me', { cookies: [deleteCookie] });
  const deletedLogin = await call('/auth/login', {
    method: 'POST',
    body: { username: deleteUser, password },
    csrfToken,
    cookies: [csrfCookie],
  });
  const [deleteAuditRows] = await connection.query(
    'SELECT action, user_id, actor, result, detail FROM audit_logs WHERE action = ? AND actor = ? ORDER BY created_at DESC LIMIT 1',
    ['USER_DELETE', superUser],
  );
  assert(
    deleteEmpty.status === 200 &&
      deleteEmpty.body.code === 0 &&
      deleteEmpty.body.data?.deleted === true &&
      deleteEmpty.body.data?.user?.username === deleteUser &&
      deleteEmpty.body.data?.resourceCount === 0 &&
      deleteEmpty.body.data?.uploadTaskCount === 0 &&
      deleteEmpty.body.data?.forced === false &&
      Number(deletedRows[0]?.c) === 0 &&
      deletedOldSession.status === 401 &&
      deletedLogin.status === 401 &&
      deleteAuditRows[0]?.action === 'USER_DELETE' &&
      deleteAuditRows[0]?.user_id === superUser &&
      deleteAuditRows[0]?.result === 'SUCCESS' &&
      String(deleteAuditRows[0]?.detail ?? '').includes(deleteUser),
    '超管删除空子管理员成功：账号/会话立即失效且写 USER_DELETE 操作日志',
  );
  const recreated = await call('/admin/users', {
    method: 'POST',
    body: { username: deleteUser },
    csrfToken,
    cookies: [csrfCookie, superCookie],
  });
  assert(
    recreated.status === 201 && recreated.body.data?.user?.username === deleteUser,
    '被删除账号名可重新创建（物理删除、无残留唯一约束占用）',
  );

  // 7.6 删除有资源/上传任务的子管理员：先 409 提示数量，须 force=true 才强制删除
  const richCookie = await login(deleteRichUser);
  const richForm = new FormData();
  richForm.append(
    'file',
    new Blob([Buffer.from('probe delete resource content')], { type: 'text/plain' }),
    'probe-delete-note.txt',
  );
  richForm.append('lastModified', '0');
  const richUploadRes = await fetch(`${baseUrl}/${apiPrefix}/uploads/direct`, {
    method: 'POST',
    headers: { 'X-CSRF-Token': csrfToken, Cookie: [csrfCookie, richCookie].join('; ') },
    body: richForm,
  });
  const richUpload = await richUploadRes.json();
  const richResourceId = richUpload?.data?.id;
  const [richResourceRows] = await connection.query(
    'SELECT relative_path FROM resources WHERE id = ?',
    [richResourceId ?? ''],
  );
  const richRelativePath = richResourceRows[0]?.relative_path;
  const richTaskKey = createHash('sha256').update(`probe-delete-task-${suffix}`).digest('hex');
  const richInit = await call('/uploads/init', {
    method: 'POST',
    body: {
      fileKey: richTaskKey,
      name: 'probe-delete-task.pdf',
      mime: 'application/pdf',
      size: 22020096,
      lastModified: 1760000000000,
      chunkSize: 5242880,
      totalChunks: 5,
      chunkHashes: Array.from({ length: 5 }, (_, index) =>
        createHash('sha256').update(`probe-delete-chunk-${index}-${suffix}`).digest('hex'),
      ),
    },
    csrfToken,
    cookies: [csrfCookie, richCookie],
  });
  const richUploadId = richInit.body?.data?.uploadId;
  const richFilePath = richRelativePath ? resolve(storageRoot, richRelativePath) : '';
  const richTaskDir = richUploadId ? resolve(tempRoot, richUploadId) : '';
  assert(
    richUploadRes.status === 200 &&
      typeof richResourceId === 'string' &&
      typeof richRelativePath === 'string' &&
      existsSync(richFilePath) &&
      richInit.status === 200 &&
      typeof richUploadId === 'string' &&
      existsSync(richTaskDir),
    '准备强制删除场景：目标账号已上传 1 个资源并创建 1 个上传任务（物理文件/临时目录已存在）',
  );
  const conflictDelete = await call(`/admin/users/${deleteRichUser}`, {
    method: 'DELETE',
    csrfToken,
    cookies: [csrfCookie, superCookie],
  });
  const [richBeforeRows] = await connection.query('SELECT COUNT(*) AS c FROM users WHERE id = ?', [
    deleteRichUser,
  ]);
  const [richResBefore] = await connection.query(
    'SELECT COUNT(*) AS c FROM resources WHERE id = ?',
    [richResourceId ?? ''],
  );
  const [richTaskBefore] = await connection.query(
    'SELECT COUNT(*) AS c FROM upload_tasks WHERE id = ?',
    [richUploadId ?? ''],
  );
  assert(
    conflictDelete.status === 409 &&
      conflictDelete.body?.code === 409 &&
      conflictDelete.body?.data?.requiresForce === true &&
      conflictDelete.body?.data?.resourceCount === 1 &&
      conflictDelete.body?.data?.uploadTaskCount === 1 &&
      Number(richBeforeRows[0]?.c) === 1 &&
      Number(richResBefore[0]?.c) === 1 &&
      Number(richTaskBefore[0]?.c) === 1 &&
      existsSync(richFilePath) &&
      existsSync(richTaskDir),
    '目标有资源/上传任务时未带 force 返回 409 与数量明细，账号与数据均未变更',
  );
  const forcedDelete = await call(`/admin/users/${deleteRichUser}?force=true`, {
    method: 'DELETE',
    csrfToken,
    cookies: [csrfCookie, superCookie],
  });
  const [richAfterRows] = await connection.query('SELECT COUNT(*) AS c FROM users WHERE id = ?', [
    deleteRichUser,
  ]);
  const [richResAfter] = await connection.query(
    'SELECT COUNT(*) AS c FROM resources WHERE id = ?',
    [richResourceId ?? ''],
  );
  const [richTaskAfter] = await connection.query(
    'SELECT COUNT(*) AS c FROM upload_tasks WHERE id = ?',
    [richUploadId ?? ''],
  );
  const [richHistoryRows] = await connection.query(
    'SELECT action, user_id, actor FROM audit_logs WHERE actor = ?',
    [deleteRichUser],
  );
  await new Promise((r) => setTimeout(r, 150));
  const [forcedAuditRows] = await connection.query(
    'SELECT action, detail FROM audit_logs WHERE action = ? AND actor = ? AND detail LIKE ? ORDER BY created_at DESC LIMIT 1',
    ['USER_DELETE', superUser, '%强制清理资源 1 个%'],
  );
  const richOldSession = await call('/auth/me', { cookies: [richCookie] });
  assert(
    forcedDelete.status === 200 &&
      forcedDelete.body?.data?.deleted === true &&
      forcedDelete.body?.data?.forced === true &&
      forcedDelete.body?.data?.resourceCount === 1 &&
      forcedDelete.body?.data?.uploadTaskCount === 1 &&
      Number(richAfterRows[0]?.c) === 0 &&
      Number(richResAfter[0]?.c) === 0 &&
      Number(richTaskAfter[0]?.c) === 0 &&
      !existsSync(richFilePath) &&
      !existsSync(richTaskDir) &&
      richHistoryRows.length > 0 &&
      richHistoryRows.every((row) => row.user_id === null && row.actor === deleteRichUser) &&
      forcedAuditRows[0]?.action === 'USER_DELETE' &&
      String(forcedAuditRows[0]?.detail ?? '').includes('强制清理资源 1 个') &&
      richOldSession.status === 401,
    'force=true 强制删除：账号/资源/物理文件/上传任务/临时目录全清、历史日志保留并脱钩、原会话 401',
  );

  // 8. 操作日志
  const [logs] = await connection.query(
    'SELECT action, user_id, actor, ip, result, detail FROM audit_logs WHERE actor LIKE ? OR actor LIKE ? ORDER BY created_at ASC',
    ['__probe_admin_users_%', '__probe_sub_%'],
  );
  const actions = ['USER_CREATE', 'USER_STATUS_UPDATE', 'USER_PASSWORD_RESET', 'USER_DELETE'];
  assert(
    actions.every((a) =>
      logs.some((l) => l.action === a && l.result === 'SUCCESS' && l.ip === '127.0.0.1'),
    ) &&
      !JSON.stringify(logs).includes(initialPassword) &&
      !JSON.stringify(logs).includes(resetPassword),
    '三类管理操作均写操作日志且不含明文初始密码',
  );
} catch (err) {
  console.error(`探针执行异常：${err.message}`);
  failures.push('探针执行异常');
} finally {
  if (connection) {
    try {
      await cleanup(connection, [
        superUser,
        subUser,
        createdUser,
        deleteUser,
        deleteRichUser,
        super2User,
      ]);
      console.log('OK  探针数据已清理（audit_logs / sessions / users）');
    } catch (err) {
      console.error(`探针清理失败：${err.message}`);
      failures.push('探针清理失败');
    }
    await connection.end().catch(() => {});
  }
  if (failures.length) {
    console.error(`T-3.7 子管理员管理探针未通过：${failures.length} 项`);
    process.exitCode = 1;
  } else {
    console.log('T-3.7 子管理员管理接口探针全部通过（FR-05 / P06）');
  }
}
