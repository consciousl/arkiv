import { randomBytes, randomInt } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import bcrypt from 'bcryptjs';
import { AppConfigService } from '../../config/config.service';
import { AppError } from '../errors/app-error';

const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const DIGITS = '23456789';
const SYMBOLS = '@#%!*+-_=';
const ALL = LOWER + UPPER + DIGITS + SYMBOLS;

function pick(pool: string): string {
  return pool[randomInt(pool.length)];
}

/**
 * 密码不可逆哈希与强度策略（T-3.1 / FR-04 / §6.2）：
 * - 统一使用 bcryptjs，成本参数由 PASSWORD_HASH_ROUNDS 配置化
 * - verify 走 bcryptjs.compare（恒定时间比较）
 * - 明文密码绝不写入日志或响应；本服务自身不输出任何日志
 */
@Injectable()
export class PasswordService {
  constructor(private readonly config: AppConfigService) {}

  /** 与真实哈希同成本的哑哈希缓存：账号不存在/停用时仍执行同量级 bcrypt 比较（T-3.2 / FR-01） */
  private dummyHashPromise?: Promise<string>;

  get rounds(): number {
    return this.config.admin.passwordHashRounds;
  }

  /** 校验密码强度策略，失败返回可展示中文提示 */
  assertStrength(plain: string, username?: string): void {
    const min = this.config.admin.passwordMinLength;
    if (typeof plain !== 'string' || plain.length < min || plain.length > 128) {
      throw AppError.badRequest(`密码长度须为 ${min}～128 位`);
    }
    const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9\s]/].filter((re) =>
      re.test(plain),
    ).length;
    if (classes < 3) {
      throw AppError.badRequest('密码须至少包含大写字母、小写字母、数字、特殊字符中的三类');
    }
    if (/\s/.test(plain)) {
      throw AppError.badRequest('密码不能包含空白字符');
    }
    if (username && username.length >= 3 && plain.toLowerCase().includes(username.toLowerCase())) {
      throw AppError.badRequest('密码不能包含账号名');
    }
  }

  async hash(plain: string): Promise<string> {
    return bcrypt.hash(plain, this.rounds);
  }

  async verify(plain: string, hash: string): Promise<boolean> {
    if (!plain || !hash) return false;
    return bcrypt.compare(plain, hash);
  }

  /** 账号不存在或停用时消耗与真实校验相同的 bcrypt 时间，避免通过响应耗时探测账号存在性 */
  async verifyDummy(plain: string): Promise<boolean> {
    if (!plain) return false;
    this.dummyHashPromise ??= bcrypt.hash(randomBytes(32).toString('base64url'), this.rounds);
    const dummyHash = await this.dummyHashPromise;
    return bcrypt.compare(plain, dummyHash);
  }

  /** 生成满足强度策略的随机初始密码（供 T-3.7 创建/重置子管理员使用） */
  generateInitialPassword(): string {
    const chars = [pick(LOWER), pick(UPPER), pick(DIGITS), pick(SYMBOLS)];
    const min = Math.max(this.config.admin.passwordMinLength, 12);
    while (chars.length < min) chars.push(pick(ALL));
    for (let i = chars.length - 1; i > 0; i -= 1) {
      const j = randomInt(i + 1);
      [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    return chars.join('');
  }
}
