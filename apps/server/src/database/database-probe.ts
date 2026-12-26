import type { DbState } from '@arkiv/shared';
import { Injectable } from '@nestjs/common';
import mysql from 'mysql2/promise';
import { AppConfigService } from '../config/config.service';

/**
 * 数据访问层：探测本机 MySQL 连通性（T-0.6 的 /health 用）。
 * 连接信息从只读配置服务读取；每次探测用完即关闭连接，不持有常驻句柄，便于优雅退出。
 * T-1.8 会用统一连接池/事务工具替换本文件的直连方式。
 */
@Injectable()
export class DatabaseProbe {
  constructor(private readonly config: AppConfigService) {}

  async check(): Promise<DbState> {
    const { host, port, name, user, password } = this.config.database;
    let connection;
    try {
      connection = await mysql.createConnection({
        host,
        port,
        user,
        password,
        database: name,
        connectTimeout: 2000,
        allowPublicKeyRetrieval: true,
      });
      await connection.query('SELECT 1');
      return 'up';
    } catch {
      return 'down';
    } finally {
      await connection?.end().catch(() => {});
    }
  }
}
