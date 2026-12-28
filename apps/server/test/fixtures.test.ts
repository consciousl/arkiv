import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  ROOT,
  TestClient,
  cleanupTestUsers,
  createTestUser,
  queryRows,
  startTestServer,
  withRollbackTransaction,
} from './helpers';

const runPrefix = `__test_fixture_${Date.now()}_${process.pid}_`;

afterAll(async () => {
  // 兜底清理本进程内所有测试前缀数据（用例内已各自清理，这里防御断言失败时残留）
  await cleanupTestUsers(runPrefix);
});

describe('T-14.1 测试框架与夹具', () => {
  it('事务回滚夹具：事务内写入可读，回滚后不留任何持久化记录', async () => {
    const prefix = `${runPrefix}rollback_`;
    const id = randomUUID();
    const username = `${prefix}user`;

    await withRollbackTransaction(async (conn) => {
      await conn.execute(
        `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
         VALUES (?, ?, 'not-a-real-hash', 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
        [id, username],
      );
      const [insideRows] = await conn.query('SELECT COUNT(*) AS n FROM users WHERE id = ?', [id]);
      expect(Number((insideRows as Array<{ n: number }>)[0].n)).toBe(1);
    });

    const remaining = await queryRows<{ n: number }>(
      'SELECT COUNT(*) AS n FROM users WHERE LEFT(username, ?) = ?',
      [prefix.length, prefix],
    );
    expect(Number(remaining[0].n)).toBe(0);
  });

  it('清理夹具按用户名前缀隔离，只删除指定前缀的数据', async () => {
    const prefixA = `${runPrefix}cleanA_`;
    const prefixB = `${runPrefix}cleanB_`;
    const userA = await createTestUser({ username: `${prefixA}user` });
    const userB = await createTestUser({ username: `${prefixB}user` });

    try {
      const counts = await cleanupTestUsers(prefixA);
      expect(counts.users).toBe(1);

      const rowsA = await queryRows<{ n: number }>('SELECT COUNT(*) AS n FROM users WHERE id = ?', [
        userA.id,
      ]);
      const rowsB = await queryRows<{ n: number }>('SELECT COUNT(*) AS n FROM users WHERE id = ?', [
        userB.id,
      ]);
      expect(Number(rowsA[0].n)).toBe(0);
      expect(Number(rowsB[0].n)).toBe(1);
    } finally {
      await cleanupTestUsers(prefixA);
      await cleanupTestUsers(prefixB);
    }
  });

  it('服务端夹具：隔离存储目录、健康检查、登录态辅助函数、清理与可重复启动', async () => {
    const prefix = `${runPrefix}server_`;
    const user = await createTestUser({ username: `${prefix}user`, role: 'SUB_ADMIN' });

    try {
      const server = await startTestServer();
      try {
        expect(server.storageRoot).not.toBe(join(ROOT, 'storage'));
        expect(server.storageRoot.startsWith(tmpdir())).toBe(true);
        expect(existsSync(server.storageRoot)).toBe(true);
        expect(existsSync(server.tempRoot)).toBe(true);

        const health = (await fetch(`${server.baseUrl}/health`).then((res) => res.json())) as {
          app: string;
          db: string;
        };
        expect(health).toEqual({ app: 'ok', db: 'up' });

        const client = new TestClient(server);
        const login = await client.login(user.username, user.password);
        expect(login.status).toBe(200);
        expect(login.body.code).toBe(0);
        expect(login.body.data.user.username).toBe(user.username);

        const me = await client.me<{ user: { id: string; username: string; role: string } }>();
        expect(me.status).toBe(200);
        expect(me.body.code).toBe(0);
        expect(me.body.data.user.username).toBe(user.username);

        const sessionRows = await queryRows<{ n: number }>(
          'SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?',
          [user.id],
        );
        expect(Number(sessionRows[0].n)).toBeGreaterThanOrEqual(1);
      } finally {
        await server.stop();
      }
      expect(existsSync(server.runRoot)).toBe(false);

      // 第二个实例使用独立端口与独立临时目录，可重复启动且不共享状态
      const second = await startTestServer();
      try {
        expect(second.runRoot).not.toBe(server.runRoot);
        const res = await fetch(`${second.baseUrl}/health`);
        expect(res.status).toBe(200);
      } finally {
        await second.stop();
      }
      expect(existsSync(second.runRoot)).toBe(false);
    } finally {
      const counts = await cleanupTestUsers(prefix);
      expect(counts.users).toBe(1);
      const usersLeft = await queryRows<{ n: number }>(
        'SELECT COUNT(*) AS n FROM users WHERE LEFT(username, ?) = ?',
        [prefix.length, prefix],
      );
      expect(Number(usersLeft[0].n)).toBe(0);
      const sessionsLeft = await queryRows<{ n: number }>(
        'SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?',
        [user.id],
      );
      expect(Number(sessionsLeft[0].n)).toBe(0);
    }
  });
});
