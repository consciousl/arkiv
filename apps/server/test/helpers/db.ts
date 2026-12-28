import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import mysql, { type Connection, type ResultSetHeader } from 'mysql2/promise';
import { getTestDbConfig } from './config';

/** 测试用户密码（仅测试夹具使用；哈希使用 bcryptjs 与生产一致，成本取较低值加快登录测试） */
export const TEST_USER_PASSWORD = 'TestPass#2026';
const TEST_BCRYPT_ROUNDS = 6;

export type TestUserRole = 'SUPER_ADMIN' | 'SUB_ADMIN';
export type TestUserStatus = 'ACTIVE' | 'DISABLED';

export interface TestUser {
  id: string;
  username: string;
  password: string;
  role: TestUserRole;
}

export interface CreateTestUserOptions {
  username?: string;
  password?: string;
  role?: TestUserRole;
  status?: TestUserStatus;
  mustChangePassword?: boolean;
}

let userSequence = 0;

/** 生成带唯一前缀的测试用户名，同时满足 3～64 位账号规则 */
export function uniqueUsername(label: string, prefix?: string): string {
  userSequence += 1;
  const base = prefix ?? `__test_${label}_${Date.now()}_${process.pid}`;
  return `${base}_${userSequence}`.slice(0, 64);
}

/** 建立测试 MySQL 连接（timezone=Z 与 Prisma UTC 行为一致） */
export async function connectTestDb(): Promise<Connection> {
  const db = getTestDbConfig();
  return mysql.createConnection({
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database: db.database,
    allowPublicKeyRetrieval: true,
    timezone: 'Z',
  });
}

/** 执行只读/独立 SQL 查询（每次独立连接，避免测试间共享连接状态） */
export async function queryRows<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const conn = await connectTestDb();
  try {
    const [rows] = await conn.query(sql, params);
    return rows as unknown as T[];
  } finally {
    await conn.end();
  }
}

/** 执行单条写 SQL（返回受影响行数等信息） */
export async function executeSql(sql: string, params: unknown[] = []): Promise<ResultSetHeader> {
  const conn = await connectTestDb();
  try {
    const [result] = await conn.execute(sql, params as never[]);
    return result as ResultSetHeader;
  } finally {
    await conn.end();
  }
}

/**
 * 事务回滚夹具：在单个事务内执行回调，无论成功或抛错最终都回滚，不留下任何持久化数据。
 * 适合数据库约束/唯一性/状态流转等无需经过 HTTP 服务的测试。
 */
export async function withRollbackTransaction<T>(
  callback: (conn: Connection) => Promise<T>,
): Promise<T> {
  const conn = await connectTestDb();
  try {
    await conn.beginTransaction();
    try {
      return await callback(conn);
    } finally {
      await conn.rollback();
    }
  } finally {
    await conn.end();
  }
}

/** 在 MySQL 中创建测试账号（默认子管理员、已激活、无需改密），返回可登录的明文密码与 id */
export async function createTestUser(options: CreateTestUserOptions = {}): Promise<TestUser> {
  const username = options.username ?? uniqueUsername('user');
  const password = options.password ?? TEST_USER_PASSWORD;
  const role = options.role ?? 'SUB_ADMIN';
  const status = options.status ?? 'ACTIVE';
  const mustChangePassword = options.mustChangePassword ?? false;
  const id = randomUUID();
  const passwordHash = await bcrypt.hash(password, TEST_BCRYPT_ROUNDS);

  await executeSql(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, NOW(3))`,
    [id, username, passwordHash, role, status, mustChangePassword ? 1 : 0],
  );
  return { id, username, password, role };
}

export interface CleanupCounts {
  users: number;
  sessions: number;
  auditLogs: number;
  tasks: number;
  chunks: number;
  resources: number;
}

/**
 * 按用户名前缀清理测试数据（只清理本前缀创建的记录，绝不影响开发数据）：
 * 分片 → 任务 → 资源 → 审计 → 会话 → 用户，满足外键约束顺序。
 */
export async function cleanupTestUsers(prefix: string): Promise<CleanupCounts> {
  const counts: CleanupCounts = {
    users: 0,
    sessions: 0,
    auditLogs: 0,
    tasks: 0,
    chunks: 0,
    resources: 0,
  };
  const conn = await connectTestDb();
  try {
    await conn.beginTransaction();
    const [userRows] = await conn.query('SELECT id FROM users WHERE LEFT(username, ?) = ?', [
      prefix.length,
      prefix,
    ]);
    const ids = (userRows as unknown as { id: string }[]).map((row) => row.id);
    if (ids.length > 0) {
      const [chunkResult] = await conn.query(
        'DELETE FROM upload_chunks WHERE upload_id IN (SELECT id FROM upload_tasks WHERE uploader_id IN (?))',
        [ids],
      );
      counts.chunks = (chunkResult as ResultSetHeader).affectedRows;
      const [taskResult] = await conn.query('DELETE FROM upload_tasks WHERE uploader_id IN (?)', [
        ids,
      ]);
      counts.tasks = (taskResult as ResultSetHeader).affectedRows;
      const [resourceResult] = await conn.query('DELETE FROM resources WHERE uploader_id IN (?)', [
        ids,
      ]);
      counts.resources = (resourceResult as ResultSetHeader).affectedRows;
      const [auditByIdResult] = await conn.query('DELETE FROM audit_logs WHERE user_id IN (?)', [
        ids,
      ]);
      counts.auditLogs += (auditByIdResult as ResultSetHeader).affectedRows;
      const [sessionResult] = await conn.query('DELETE FROM sessions WHERE user_id IN (?)', [ids]);
      counts.sessions = (sessionResult as ResultSetHeader).affectedRows;
      const [userResult] = await conn.query('DELETE FROM users WHERE id IN (?)', [ids]);
      counts.users = (userResult as ResultSetHeader).affectedRows;
    }
    // 未登录成功/账号不存在场景仅记录 actor 字符串（无 user_id）
    const [auditByActorResult] = await conn.query(
      'DELETE FROM audit_logs WHERE LEFT(actor, ?) = ?',
      [prefix.length, prefix],
    );
    counts.auditLogs += (auditByActorResult as ResultSetHeader).affectedRows;
    await conn.commit();
    return counts;
  } catch (err) {
    await conn.rollback().catch(() => undefined);
    throw err;
  } finally {
    await conn.end();
  }
}
