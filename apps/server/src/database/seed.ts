#!/usr/bin/env node
/**
 * 初始化首个超级管理员（T-1.7 / §3 / §6.1 / FR-04）
 *
 * 读取配置中的初始超管账号、密码与哈希成本，用 bcrypt 不可逆哈希后写入 users；
 * 打上 must_change_password = true，脚本幂等（库中已有超管则不重复创建）。
 * 明文密码绝不打印日志，也不写入任何入库文件。
 *
 * 用法：npm run seed（失败退出码 1）
 */
import { PrismaClient, UserRole, UserStatus } from '@prisma/client';
import { AppConfigService } from '../config/config.service';
import { loadAppConfig } from '../config/config-loader';
import { PasswordService } from '../common/auth/password.service';
import { withConnectionLimit } from './database.service';

async function main(): Promise<void> {
  const config = loadAppConfig();
  const { initialUsername, initialPassword, passwordHashRounds } = config.admin;

  const passwords = new PasswordService(AppConfigService.fromConfig(config));
  if (initialPassword === 'CHANGE_ME') {
    throw new Error('初始超管密码未配置：请在本地 .env 中设置 ADMIN_INITIAL_PASSWORD（不入库）');
  }
  passwords.assertStrength(initialPassword, initialUsername);

  const prisma = new PrismaClient({
    datasources: {
      db: {
        url: withConnectionLimit(config.database.url, config.database.poolSize),
      },
    },
  });
  try {
    const existingSuperAdmin = await prisma.user.findFirst({
      where: { role: UserRole.SUPER_ADMIN },
      select: { id: true, username: true },
    });
    if (existingSuperAdmin) {
      console.log(`已存在超级管理员（${existingSuperAdmin.username}），跳过初始化（脚本幂等）。`);
      return;
    }

    const conflicting = await prisma.user.findUnique({
      where: { username: initialUsername },
      select: { id: true, role: true },
    });
    if (conflicting) {
      throw new Error(
        `账号 ${initialUsername} 已存在（角色 ${conflicting.role}），但不是超级管理员；请检查配置或数据库`,
      );
    }

    const passwordHash = await passwords.hash(initialPassword);
    const created = await prisma.user.create({
      data: {
        username: initialUsername,
        passwordHash,
        role: UserRole.SUPER_ADMIN,
        status: UserStatus.ACTIVE,
        mustChangePassword: true,
      },
      select: { id: true, username: true, role: true, mustChangePassword: true },
    });
    console.log(
      `首个超级管理员已创建：${created.username}（role=${created.role}，` +
        `must_change_password=${created.mustChangePassword}，bcrypt rounds=${passwordHashRounds}）。` +
        '首次登录须修改密码；明文密码仅来自本地 .env，未写入日志。',
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`初始化超管失败：${message}`);
  process.exitCode = 1;
});
