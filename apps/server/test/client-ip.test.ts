import { afterAll, describe, expect, it } from 'vitest';
import { normalizeIp, resolveClientIp } from '../src/common/request-ip';
import { TestClient, cleanupTestUsers, queryRows, startTestServer } from './helpers';

const runPrefix = `__test_clientip_${Date.now()}_${process.pid}_`;
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitAuditRows(
  actor: string,
  expectedCount: number,
): Promise<Array<{ ip: string | null }>> {
  let rows: Array<{ ip: string | null }> = [];
  for (let attempt = 0; attempt < 40; attempt += 1) {
    rows = await queryRows<{ ip: string | null }>(
      'SELECT ip FROM audit_logs WHERE actor = ? ORDER BY created_at ASC, id ASC',
      [actor],
    );
    if (rows.length >= expectedCount) return rows;
    await delay(100);
  }
  return rows;
}

function loginWithForwardedFor(
  client: TestClient,
  username: string,
  forwardedFor: string,
): Promise<{ status: number; body: { code: number } }> {
  return client.json('/auth/login', {
    method: 'POST',
    headers: { 'X-Forwarded-For': forwardedFor },
    body: JSON.stringify({ username, password: 'WrongPass#2026' }),
  }) as Promise<{ status: number; body: { code: number } }>;
}

afterAll(async () => {
  await cleanupTestUsers(runPrefix);
});

describe('T-17.1 反向代理真实客户端 IP 解析（§8.1）', () => {
  it('纯函数：默认不信任 X-Forwarded-For，受信代理时从右向左跳过受信地址', () => {
    expect(normalizeIp('::ffff:127.0.0.1')).toBe('127.0.0.1');
    expect(normalizeIp(' 2001:DB8::1 ')).toBe('2001:db8::1');
    expect(normalizeIp('not-an-ip')).toBeUndefined();
    expect(normalizeIp('')).toBeUndefined();

    const spoofed = {
      socket: { remoteAddress: '203.0.113.5' },
      headers: { 'x-forwarded-for': '198.51.100.1, 127.0.0.1' },
    };
    // 直连地址不在受信列表：忽略伪造头
    expect(resolveClientIp(spoofed, [])).toBe('203.0.113.5');
    expect(resolveClientIp(spoofed, ['127.0.0.1'])).toBe('203.0.113.5');

    const viaProxy = {
      socket: { remoteAddress: '::ffff:127.0.0.1' },
      headers: { 'X-Forwarded-For': '10.9.9.9, 198.51.100.10, 127.0.0.1' },
    };
    // 跳过最右侧受信代理，取第一个非受信地址；左侧伪造值被忽略
    expect(resolveClientIp(viaProxy, ['127.0.0.1'])).toBe('198.51.100.10');
    // 支持多级受信代理链
    expect(
      resolveClientIp(
        {
          socket: { remoteAddress: '10.0.0.3' },
          headers: { 'x-forwarded-for': '198.51.100.20, 10.0.0.2, 10.0.0.3' },
        },
        ['10.0.0.2', '10.0.0.3'],
      ),
    ).toBe('198.51.100.20');
    // 空值 / 畸形值 / 全部为受信代理时降级为直连地址
    expect(
      resolveClientIp(
        { socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '' } },
        ['127.0.0.1'],
      ),
    ).toBe('127.0.0.1');
    expect(
      resolveClientIp(
        {
          socket: { remoteAddress: '127.0.0.1' },
          headers: { 'x-forwarded-for': 'bad, 127.0.0.1' },
        },
        ['127.0.0.1'],
      ),
    ).toBe('127.0.0.1');
    expect(
      resolveClientIp(
        { socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '127.0.0.1' } },
        ['127.0.0.1'],
      ),
    ).toBe('127.0.0.1');
    // 数组形式多值头按链解析
    expect(
      resolveClientIp(
        {
          socket: { remoteAddress: '127.0.0.1' },
          headers: { 'x-forwarded-for': ['198.51.100.30', '127.0.0.1'] },
        },
        ['127.0.0.1'],
      ),
    ).toBe('198.51.100.30');
  });

  it('集成：受信 Nginx 反代下审计 IP 与匿名登录限流均按真实客户端隔离', async () => {
    const actorA = `${runPrefix}proxy_a`;
    const actorB = `${runPrefix}proxy_b`;
    const server = await startTestServer({
      env: {
        TRUSTED_PROXY_IPS: '127.0.0.1',
        RATE_LIMIT_LOGIN_MAX: '2',
        RATE_LIMIT_LOGIN_WINDOW_SECONDS: '60',
      },
    });
    try {
      const client = new TestClient(server);

      // 同一真实客户端 198.51.100.10：前两次失败（左侧任意伪造值），第 3 次触发该客户端桶 429
      const first = await loginWithForwardedFor(client, actorA, '198.51.100.10, 127.0.0.1');
      const second = await loginWithForwardedFor(
        client,
        actorA,
        '10.9.9.9, 198.51.100.10, 127.0.0.1',
      );
      const third = await loginWithForwardedFor(
        client,
        actorA,
        '203.0.113.99, 198.51.100.10, 127.0.0.1',
      );
      expect(first.status).toBe(401);
      expect(second.status).toBe(401);
      expect(third.status).toBe(429);

      // 另一真实客户端 198.51.100.11 不共享前者的限流桶
      const other = await loginWithForwardedFor(client, actorB, '198.51.100.11, 127.0.0.1');
      expect(other.status).toBe(401);

      const rowsA = await waitAuditRows(actorA, 2);
      const rowsB = await waitAuditRows(actorB, 1);
      expect(rowsA.map((row) => row.ip)).toEqual(['198.51.100.10', '198.51.100.10']);
      expect(rowsB.map((row) => row.ip)).toEqual(['198.51.100.11']);
    } finally {
      await server.stop();
    }
  });

  it('集成：默认未配置受信代理时直连伪造 X-Forwarded-For 不污染审计 IP', async () => {
    const actor = `${runPrefix}untrusted`;
    const server = await startTestServer({ env: { TRUSTED_PROXY_IPS: '' } });
    try {
      const client = new TestClient(server);
      const res = await loginWithForwardedFor(client, actor, '203.0.113.77, 127.0.0.1');
      expect(res.status).toBe(401);
      const rows = await waitAuditRows(actor, 1);
      expect(rows.map((row) => row.ip)).toEqual(['127.0.0.1']);
    } finally {
      await server.stop();
    }
  });
});
