import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorCode, type DirectUploadResult, type UploadInitResult } from '@arkiv/shared';
import {
  cleanupTestUsers,
  createTestClient,
  createTestUser,
  queryRows,
  startTestServer,
  uniqueUsername,
  type JsonResult,
  type TestClient,
  type TestServer,
  type TestUser,
} from './helpers';

/**
 * T-14.3 鉴权与越权测试（§6.4 / §3 / §5.3 第 9 行）
 *
 * 覆盖：未登录访问受保护接口全部 401、子管理员删他人资源 403（单条与批量）且数据未变更、
 * 子管理员操作他人 upload_id（分片/合并/取消/进度）403 且任务未变更、
 * 子管理员访问超管专属接口（操作日志、账号管理）403 且数据未变更、会话 cookie 篡改 401。
 * 约束：全部断言为 401/越权错误（403），且资源、文件、任务、账号数据均未变更。
 */

const MB = 1024 * 1024;
const CHUNK_SIZE = 5 * MB;
const TASK_SIZE = CHUNK_SIZE * 4 + 4096; // 20,975,616 B > 20MB：5 片
const TASK_CHUNKS = 5;
const LAST_MODIFIED = 1760000000000;
const SESSION_COOKIE = 'arkiv_session';

const runPrefix = `__test_t143_${Date.now()}_${process.pid}_`;
let server: TestServer;
let owner: TestUser;
let other: TestUser;
let admin: TestUser;
let ownerResource: DirectUploadResult;
let ownerContent: string;
let ownerTaskId: string;

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function expectUnauthorized(result: JsonResult): void {
  expect(result.status).toBe(401);
  expect(result.body.code).toBe(ErrorCode.UNAUTHORIZED);
  expect(result.body.data).toBeNull();
}

function expectForbidden(result: JsonResult): void {
  expect(result.status).toBe(403);
  expect(result.body.code).toBe(ErrorCode.FORBIDDEN);
  expect(result.body.data).toBeNull();
}

/** 发送不带请求体的原始方法请求（用于匿名探测受保护路由） */
function sendRaw(
  client: TestClient,
  method: string,
  path: string,
  body?: unknown,
): Promise<JsonResult> {
  if (method === 'GET') return client.get(path);
  return client.json(path, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function uploadDirect(
  client: TestClient,
  filename: string,
  content: string,
): Promise<DirectUploadResult> {
  const form = new FormData();
  form.append('file', new Blob([content], { type: 'text/plain' }), filename);
  const result = await client.postForm<DirectUploadResult>('/uploads/direct', form);
  expect(result.status).toBe(200);
  expect(result.body.code).toBe(ErrorCode.SUCCESS);
  return result.body.data;
}

interface ResourceDbRow {
  id: string;
  uploader_id: string;
  relative_path: string;
  original_name: string;
}

async function resourceRow(id: string): Promise<ResourceDbRow | null> {
  const rows = await queryRows<ResourceDbRow>(
    'SELECT id, uploader_id, relative_path, original_name FROM resources WHERE id = ?',
    [id],
  );
  return rows[0] ?? null;
}

async function resourceCount(uploaderId: string): Promise<number> {
  const rows = await queryRows<{ c: number | string }>(
    'SELECT COUNT(*) AS c FROM resources WHERE uploader_id = ?',
    [uploaderId],
  );
  return Number(rows[0].c);
}

interface TaskDbRow {
  id: string;
  uploader_id: string;
  status: string;
  lock_at: Date | null;
}

async function taskRow(id: string): Promise<TaskDbRow | null> {
  const rows = await queryRows<TaskDbRow>(
    'SELECT id, uploader_id, status, lock_at FROM upload_tasks WHERE id = ?',
    [id],
  );
  return rows[0] ?? null;
}

async function chunkCount(uploadId: string): Promise<number> {
  const rows = await queryRows<{ c: number | string }>(
    'SELECT COUNT(*) AS c FROM upload_chunks WHERE upload_id = ?',
    [uploadId],
  );
  return Number(rows[0].c);
}

async function userStatus(userId: string): Promise<string | null> {
  const rows = await queryRows<{ status: string }>('SELECT status FROM users WHERE id = ?', [
    userId,
  ]);
  return rows[0]?.status ?? null;
}

async function userCountByUsernamePrefix(prefix: string): Promise<number> {
  const rows = await queryRows<{ c: number | string }>(
    'SELECT COUNT(*) AS c FROM users WHERE LEFT(username, ?) = ?',
    [prefix.length, prefix],
  );
  return Number(rows[0].c);
}

describe('T-14.3 鉴权与越权', () => {
  beforeAll(async () => {
    server = await startTestServer();
    owner = await createTestUser({ username: uniqueUsername('owner', runPrefix) });
    other = await createTestUser({ username: uniqueUsername('other', runPrefix) });
    admin = await createTestUser({
      username: uniqueUsername('admin', runPrefix),
      role: 'SUPER_ADMIN',
    });

    // 归属人：直传一条资源（用于他人删除越权与匿名探测）
    const ownerClient = createTestClient(server);
    await ownerClient.loginAs(owner);
    ownerContent = `归属人资源 ${Date.now()}`;
    ownerResource = await uploadDirect(ownerClient, `owner-note-${Date.now()}.txt`, ownerContent);

    // 归属人：初始化一个分片任务（不传分片，供他人越权操作）
    const chunkHashes = Array.from({ length: TASK_CHUNKS }, (_, index) =>
      sha256(`placeholder-chunk-${index}-${runPrefix}`),
    );
    const contentHash = sha256(`placeholder-file-${runPrefix}`);
    const taskName = `owner-task-${Date.now()}.zip`;
    const fileKey = sha256(
      `${taskName.toLowerCase()}|${TASK_SIZE}|${LAST_MODIFIED}|${contentHash}`,
    );
    const initResult = await ownerClient.post<UploadInitResult>('/uploads/init', {
      fileKey,
      name: taskName,
      size: TASK_SIZE,
      mime: 'application/zip',
      lastModified: LAST_MODIFIED,
      chunkSize: CHUNK_SIZE,
      totalChunks: TASK_CHUNKS,
      chunkHashes,
    });
    expect(initResult.status).toBe(200);
    expect(initResult.body.code).toBe(ErrorCode.SUCCESS);
    ownerTaskId = initResult.body.data.uploadId;

    const row = await taskRow(ownerTaskId);
    expect(row?.uploader_id).toBe(owner.id);
    expect(row?.status).toBe('INIT');
  }, 120000);

  afterAll(async () => {
    if (server) await server.stop();
    await cleanupTestUsers(runPrefix);
  });

  it('未登录访问受保护接口：全部 401 且不产生任何数据变更', async () => {
    const anonymous = createTestClient(server);
    const resourcesBefore = await resourceCount(owner.id);
    const taskBefore = await taskRow(ownerTaskId);

    // 公开接口仍可用：健康检查、CSRF 下发、登录失败返回 401
    const health = await fetch(`${server.baseUrl}/health`);
    expect(health.status).toBe(200);
    const csrf = await anonymous.get<{ csrfToken: string }>('/auth/csrf');
    expect(csrf.status).toBe(200);
    expect(csrf.body.code).toBe(ErrorCode.SUCCESS);
    expect(typeof csrf.body.data.csrfToken).toBe('string');
    const badLogin = await anonymous.post('/auth/login', {
      username: owner.username,
      password: 'WrongPass#2026',
    });
    expect(badLogin.status).toBe(401);
    expect(badLogin.body.code).toBe(ErrorCode.INVALID_CREDENTIALS);

    const fakeHash = sha256('x');
    const protectedRequests: Array<{ method: string; path: string; body?: unknown }> = [
      { method: 'GET', path: '/auth/me' },
      { method: 'POST', path: '/auth/change-password', body: {} },
      { method: 'POST', path: '/auth/logout' },
      { method: 'GET', path: '/resources' },
      { method: 'GET', path: '/resources/uploaders' },
      { method: 'GET', path: `/resources/${ownerResource.id}/preview` },
      { method: 'GET', path: `/resources/${ownerResource.id}/content` },
      { method: 'GET', path: `/resources/${ownerResource.id}/download` },
      { method: 'DELETE', path: `/resources/${ownerResource.id}` },
      { method: 'DELETE', path: '/resources/batch', body: { ids: [ownerResource.id] } },
      { method: 'GET', path: '/uploads/config' },
      { method: 'POST', path: '/uploads/init', body: {} },
      {
        method: 'POST',
        path: `/uploads/${ownerTaskId}/chunks?index=0&hash=${fakeHash}`,
      },
      { method: 'POST', path: `/uploads/${ownerTaskId}/merge`, body: {} },
      { method: 'POST', path: `/uploads/${ownerTaskId}/cancel`, body: {} },
      { method: 'GET', path: `/uploads/${ownerTaskId}/progress` },
      { method: 'POST', path: '/uploads/direct' },
      { method: 'GET', path: '/audit/logs' },
      { method: 'GET', path: '/admin/users' },
      { method: 'POST', path: '/admin/users', body: {} },
      { method: 'PATCH', path: `/admin/users/${owner.id}/status`, body: { status: 'DISABLED' } },
      {
        method: 'POST',
        path: `/admin/users/${owner.id}/reset-password`,
        body: {},
      },
      { method: 'DELETE', path: `/admin/users/${owner.id}` },
    ];
    for (const request of protectedRequests) {
      const result = await sendRaw(anonymous, request.method, request.path, request.body);
      expectUnauthorized(result);
    }

    // 数据未变更：资源/文件/任务/分片均保持原样
    expect(await resourceCount(owner.id)).toBe(resourcesBefore);
    const row = await resourceRow(ownerResource.id);
    expect(row).not.toBeNull();
    expect(existsSync(join(server.storageRoot, row!.relative_path))).toBe(true);
    const task = await taskRow(ownerTaskId);
    expect(task?.status).toBe(taskBefore?.status);
    expect(task?.lock_at).toBeNull();
    expect(await chunkCount(ownerTaskId)).toBe(0);
  });

  it('子管理员删他人资源：单条 403、批量逐条 forbidden，资源记录与磁盘文件未变更', async () => {
    const otherClient = createTestClient(server);
    await otherClient.loginAs(other);
    expect(other.role).toBe('SUB_ADMIN');

    const before = await resourceRow(ownerResource.id);
    expect(before).not.toBeNull();
    const finalFile = join(server.storageRoot, before!.relative_path);
    expect(existsSync(finalFile)).toBe(true);

    // 单条删除他人资源：403
    const single = await otherClient.delete(`/resources/${ownerResource.id}`);
    expectForbidden(single);

    // 批量删除混合（他人资源）：逐条 forbidden，succeeded=0
    const batch = await otherClient.delete<{
      total: number;
      succeeded: number;
      failed: number;
      items: Array<{ id: string; status: string; deleted: boolean }>;
    }>('/resources/batch', { ids: [ownerResource.id] });
    expect(batch.status).toBe(200);
    expect(batch.body.code).toBe(ErrorCode.SUCCESS);
    expect(batch.body.data.total).toBe(1);
    expect(batch.body.data.succeeded).toBe(0);
    expect(batch.body.data.failed).toBe(1);
    expect(batch.body.data.items[0]).toMatchObject({
      id: ownerResource.id,
      status: 'forbidden',
      deleted: false,
    });

    // 数据未变更：资源记录仍在、磁盘文件仍在、归属人自己仍可读取内容
    const after = await resourceRow(ownerResource.id);
    expect(after).not.toBeNull();
    expect(existsSync(finalFile)).toBe(true);
    const ownerClient = createTestClient(server);
    await ownerClient.loginAs(owner);
    const content = await ownerClient.fetch(`/resources/${ownerResource.id}/content`);
    expect(content.status).toBe(200);
    expect(await content.text()).toBe(ownerContent);
  });

  it('子管理员操作他人 upload_id：分片/合并/取消/进度全部 403 且任务与临时目录未变更', async () => {
    const otherClient = createTestClient(server);
    await otherClient.loginAs(other);
    const before = await taskRow(ownerTaskId);
    expect(before).not.toBeNull();
    const taskTempDir = join(server.tempRoot, ownerTaskId);
    expect(existsSync(taskTempDir)).toBe(true);

    const fakeHash = sha256('other-user-chunk');
    const chunk = await otherClient.postBinary(
      `/uploads/${ownerTaskId}/chunks?index=0&hash=${fakeHash}`,
      Buffer.from('not-my-task'),
    );
    expectForbidden(chunk);

    const merge = await otherClient.post(`/uploads/${ownerTaskId}/merge`, {
      uploadId: ownerTaskId,
      fileHash: sha256('other-user-file'),
    });
    expectForbidden(merge);

    const cancel = await otherClient.post(`/uploads/${ownerTaskId}/cancel`, {
      uploadId: ownerTaskId,
    });
    expectForbidden(cancel);

    const progress = await otherClient.get(`/uploads/${ownerTaskId}/progress`);
    expectForbidden(progress);

    // 数据未变更：任务仍在且状态/锁未变、无分片登记、临时目录无文件
    const after = await taskRow(ownerTaskId);
    expect(after).not.toBeNull();
    expect(after!.uploader_id).toBe(owner.id);
    expect(after!.status).toBe(before!.status);
    expect(after!.lock_at).toBeNull();
    expect(await chunkCount(ownerTaskId)).toBe(0);
    expect(existsSync(taskTempDir)).toBe(true);

    // 任务仍可被归属人正常使用（进度查询 200）
    const ownerClient = createTestClient(server);
    await ownerClient.loginAs(owner);
    const ownProgress = await ownerClient.get<{ uploadId: string; status: string }>(
      `/uploads/${ownerTaskId}/progress`,
    );
    expect(ownProgress.status).toBe(200);
    expect(ownProgress.body.data.uploadId).toBe(ownerTaskId);
  });

  it('子管理员访问超管专属接口：操作日志与账号管理全部 403 且账号数据未变更', async () => {
    const otherClient = createTestClient(server);
    await otherClient.loginAs(other);
    const otherStatusBefore = await userStatus(owner.id);
    const attemptedUsername = `${runPrefix}created_by_sub`;
    const usersBefore = await userCountByUsernamePrefix(runPrefix);

    // 操作日志（仅超管可读）
    const logs = await otherClient.get('/audit/logs');
    expectForbidden(logs);

    // 账号管理（仅超管可写）
    const list = await otherClient.get('/admin/users');
    expectForbidden(list);
    const create = await otherClient.post('/admin/users', {
      username: attemptedUsername,
      password: 'Created#2026Pass',
      role: 'SUB_ADMIN',
    });
    expectForbidden(create);
    const disable = await otherClient.json(`/admin/users/${owner.id}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status: 'DISABLED' }),
    });
    expectForbidden(disable);
    const reset = await otherClient.post(`/admin/users/${owner.id}/reset-password`, {});
    expectForbidden(reset);
    const remove = await otherClient.json(`/admin/users/${owner.id}`, { method: 'DELETE' });
    expectForbidden(remove);

    // 数据未变更：未创建新账号、归属人状态仍为 ACTIVE、仍可登录
    expect(await userCountByUsernamePrefix(runPrefix)).toBe(usersBefore);
    expect(await userStatus(owner.id)).toBe(otherStatusBefore);
    expect(otherStatusBefore).toBe('ACTIVE');
    const ownerLogin = createTestClient(server);
    const loginResult = await ownerLogin.login(owner.username, owner.password);
    expect(loginResult.status).toBe(200);
    expect(loginResult.body.code).toBe(ErrorCode.SUCCESS);

    // 对照：超管访问同样接口正常（证明 403 来自角色而非接口异常）
    const adminClient = createTestClient(server);
    await adminClient.loginAs(admin);
    const adminLogs = await adminClient.get('/audit/logs');
    expect(adminLogs.status).toBe(200);
    expect(adminLogs.body.code).toBe(ErrorCode.SUCCESS);
    const adminUsers = await adminClient.get('/admin/users');
    expect(adminUsers.status).toBe(200);
    expect(adminUsers.body.code).toBe(ErrorCode.SUCCESS);
  });

  it('会话 cookie 篡改：受保护接口 401、越权操作不生效且数据未变更', async () => {
    const client = createTestClient(server);
    await client.loginAs(owner);
    const original = client.cookie(SESSION_COOKIE);
    expect(typeof original).toBe('string');
    expect((original ?? '').length).toBeGreaterThan(10);

    // 篡改签名尾部：签名校验失败 → 401
    const tampered = `${(original ?? '').slice(0, -4)}AAAA`;
    expect(tampered).not.toBe(original);
    client.setCookie(SESSION_COOKIE, tampered);
    expectUnauthorized(await client.me());
    expectUnauthorized(await client.get('/resources'));
    expectUnauthorized(await client.delete(`/resources/${ownerResource.id}`));

    // 伪造任意会话 cookie → 401
    const forged = createTestClient(server);
    forged.setCookie(SESSION_COOKIE, 'forged-session-value');
    expectUnauthorized(await forged.me());

    // 数据未变更：资源与文件仍在
    const row = await resourceRow(ownerResource.id);
    expect(row).not.toBeNull();
    expect(existsSync(join(server.storageRoot, row!.relative_path))).toBe(true);
  });
});
