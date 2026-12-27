import { Injectable } from '@nestjs/common';
import { loadAppConfig } from './config-loader';
import type { AppConfig } from './config.types';

/**
 * 只读、类型安全的配置访问入口（T-1.3 / FR-70 / §6.5）。
 * 启动时一次性加载并通过 schema 校验，随后深度冻结；需要变更配置时改配置并重启即可生效。
 */

function deepFreeze<T>(value: T): Readonly<T> {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      deepFreeze(entry);
    }
    Object.freeze(value);
  }
  return value;
}

@Injectable()
export class AppConfigService {
  private readonly state: Readonly<AppConfig>;

  constructor() {
    this.state = deepFreeze(loadAppConfig());
  }

  /** 供独立脚本（如 seed）复用已加载配置，不走 Nest DI */
  static fromConfig(config: AppConfig): AppConfigService {
    const service = Object.create(AppConfigService.prototype) as AppConfigService;
    Object.defineProperty(service, 'state', { value: deepFreeze(config), writable: false });
    return service;
  }

  get config(): Readonly<AppConfig> {
    return this.state;
  }

  get server(): Readonly<AppConfig['server']> {
    return this.state.server;
  }

  get storage(): Readonly<AppConfig['storage']> {
    return this.state.storage;
  }

  get database(): Readonly<AppConfig['database']> {
    return this.state.database;
  }

  get upload(): Readonly<AppConfig['upload']> {
    return this.state.upload;
  }

  get session(): Readonly<AppConfig['session']> {
    return this.state.session;
  }

  get rateLimit(): Readonly<AppConfig['rateLimit']> {
    return this.state.rateLimit;
  }

  get admin(): Readonly<AppConfig['admin']> {
    return this.state.admin;
  }

  get logging(): Readonly<AppConfig['logging']> {
    return this.state.logging;
  }

  get security(): Readonly<AppConfig['security']> {
    return this.state.security;
  }
}
