import { createHash, randomBytes } from 'node:crypto';
import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { UserRole, UserStatus } from '@prisma/client';
import { AppConfigService } from '../../config/config.service';
import { DatabaseService } from '../../database/database.service';

export interface SessionIdentity {
  sessionId: string;
  userId: string;
  username: string;
  role: UserRole;
  mustChangePassword: boolean;
  expiresAt: Date;
}

export interface SessionMeta {
  ip?: string;
  userAgent?: string;
}

/**
 * 会话服务（T-2.3 / FR-02 / FR-03 / §7 会话 / §6.5 无状态会话）：
 * - 随机 256 位令牌，服务端只存 SHA-256 哈希，明文令牌仅经签名 cookie 下发
 * - 会话状态落 MySQL，进程重启后仍可校验，闲置超过 SESSION_IDLE_HOURS 失效（滑动续期）
 * - 可主动失效、按用户批量撤销、定期清理过期会话
 */
@Injectable()
export class SessionService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly database: DatabaseService,
    private readonly config: AppConfigService,
  ) {}

  onModuleInit(): void {
    void this.cleanupExpired().catch(() => {});
    const intervalMs = this.config.session.cleanupIntervalMinutes * 60_000;
    this.timer = setInterval(() => {
      void this.cleanupExpired().catch(() => {});
    }, intervalMs);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  async create(
    userId: string,
    meta: SessionMeta = {},
  ): Promise<{ token: string; expiresAt: Date }> {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + this.config.session.idleHours * 3600_000);
    await this.database.client.session.create({
      data: {
        userId,
        tokenHash: this.hashToken(token),
        ip: meta.ip?.slice(0, 64),
        userAgent: meta.userAgent?.slice(0, 255),
        expiresAt,
      },
    });
    return { token, expiresAt };
  }

  async validate(token: string): Promise<SessionIdentity | null> {
    if (!token) return null;
    const session = await this.database.client.session.findUnique({
      where: { tokenHash: this.hashToken(token) },
      include: { user: true },
    });
    if (!session) return null;

    const now = new Date();
    if (session.expiresAt <= now || session.user.status !== UserStatus.ACTIVE) {
      await this.database.client.session.deleteMany({ where: { id: session.id } });
      return null;
    }

    const expiresAt = new Date(now.getTime() + this.config.session.idleHours * 3600_000);
    await this.database.client.session.update({
      where: { id: session.id },
      data: { lastSeenAt: now, expiresAt },
    });
    return {
      sessionId: session.id,
      userId: session.user.id,
      username: session.user.username,
      role: session.user.role,
      mustChangePassword: session.user.mustChangePassword,
      expiresAt,
    };
  }

  async revoke(token: string): Promise<void> {
    if (!token) return;
    await this.database.client.session.deleteMany({
      where: { tokenHash: this.hashToken(token) },
    });
  }

  /** 撤销指定用户全部会话；可保留当前会话（改密后不立即掉线，T-3.6） */
  async revokeAllForUser(userId: string, exceptToken?: string): Promise<number> {
    const result = await this.database.client.session.deleteMany({
      where: {
        userId,
        ...(exceptToken ? { tokenHash: { not: this.hashToken(exceptToken) } } : {}),
      },
    });
    return result.count;
  }

  async cleanupExpired(): Promise<number> {
    const result = await this.database.client.session.deleteMany({
      where: { expiresAt: { lte: new Date() } },
    });
    return result.count;
  }
}
