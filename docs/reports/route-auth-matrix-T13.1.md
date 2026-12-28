# T-13.1 全接口鉴权与归属校验检查表

> 核查日期：2026-12-28 · 静态枚举范围：`apps/server/src/**/*.controller.ts` + `SessionAuthService.isPublicApiPath` + 全局 `AuthGuard` / `RolesGuard`
> 动态探测：`node scripts/probe-route-auth-matrix.mjs`（端口 3175）11 项全绿。

## 1. 守卫链路

`main.ts` 中间件顺序：安全头/CSRF/体限 → `AuthMiddleware`（覆盖 `/api/*`，含未注册路由）→ 限流 → 管道/拦截器。
全局 `AuthGuard`（`APP_GUARD`，非 `@Public()` 一律要求有效会话）、全局 `RolesGuard`（`APP_GUARD`，在 `AuthGuard` 之后执行 `@Roles`/`@SuperAdminOnly`）。角色由 `SessionService.validate` 每次实时查库获得。
公开路径白名单仅 3 条：`/health`、`/api/auth/csrf`、`/api/auth/login`（`SessionAuthService.isPublicApiPath` 与 `@Public()` 双登记）。

## 2. 路由矩阵（25 个，无遗漏）

| # | 方法与路径 | 公开/守卫 | 归属/角色校验 | 匿名探测 | 越权探测 |
| --- | --- | --- | --- | --- | --- |
| 1 | `GET /health` | `@Public()` | 无 | 200 | — |
| 2 | `GET /api/auth/csrf` | `@Public()` | 无 | 200 | — |
| 3 | `POST /api/auth/login` | `@Public()` | 账号密码校验 | 401（凭证错） | — |
| 4 | `GET /api/auth/me` | `AuthGuard` | 本人会话 | 401 | 篡改 cookie 401 |
| 5 | `POST /api/auth/change-password` | `AuthGuard` | 本人旧密码 | 401 | — |
| 6 | `POST /api/auth/logout` | `AuthGuard` | 本人会话 | 401 | — |
| 7 | `GET /api/resources` | `AuthGuard` | P03 全部可浏览 | 401 | — |
| 8 | `GET /api/resources/uploaders` | `AuthGuard` | P03 全部可浏览 | 401 | — |
| 9 | `GET /api/resources/:id/preview` | `AuthGuard` | P03 全部可预览 | 401 | — |
| 10 | `GET /api/resources/:id/content` | `AuthGuard` | P03 全部可读 | 401 | — |
| 11 | `GET /api/resources/:id/download` | `AuthGuard` | P03 全部可下载 | 401 | — |
| 12 | `DELETE /api/resources/:id` | `AuthGuard` | `assertResourceDeleteAccess`（P04/P05） | 401 | 他人资源 403 |
| 13 | `DELETE /api/resources/batch` | `AuthGuard` | 逐条 `assertResourceDeleteAccess` | 401 | 逐条 `forbidden`，`succeeded=0` |
| 14 | `GET /api/uploads/config` | `AuthGuard` | 无 | 401 | — |
| 15 | `POST /api/uploads/init` | `AuthGuard` | `uploaderId = actor.userId` | 401 | T-7.8 已验 |
| 16 | `POST /api/uploads/:upload_id/chunks` | `AuthGuard` | `assertUploadTaskOwner` | 401 | 他人任务 403 |
| 17 | `POST /api/uploads/:upload_id/merge` | `AuthGuard` | `assertUploadTaskOwner` | 401 | 他人任务 403 |
| 18 | `POST /api/uploads/:upload_id/cancel` | `AuthGuard` | `assertUploadTaskOwner` | 401 | 他人任务 403 |
| 19 | `GET /api/uploads/:upload_id/progress` | `AuthGuard` | `assertUploadTaskOwner` | 401 | 他人任务 403 |
| 20 | `POST /api/uploads/direct` | `AuthGuard` | `uploaderId = session.userId` | 401 | — |
| 21 | `GET /api/audit/logs` | `@SuperAdminOnly()` | P07 仅超管 | 401 | 子管理员 403 |
| 22 | `GET /api/admin/users` | `@SuperAdminOnly()` | P05/P06 仅超管 | 401 | 子管理员 403 |
| 23 | `POST /api/admin/users` | `@SuperAdminOnly()` | P05/P06 仅超管 | 401 | 子管理员 403 |
| 24 | `PATCH /api/admin/users/:id/status` | `@SuperAdminOnly()` | P05/P06 仅超管 | 401 | 子管理员 403 |
| 25 | `POST /api/admin/users/:id/reset-password` | `@SuperAdminOnly()` | P05/P06 仅超管 | 401 | 子管理员 403 |

## 3. 结论

- 路由枚举与代码一致，无遗漏；所有非公开接口均受全局 `AuthGuard` 保护（22 个匿名请求全部 401）。
- 超管专属接口 5 个、归属敏感接口 5 个、批量删除逐条归属校验与签名 cookie 篡改均按预期拒绝，探测前后数据与磁盘文件无变化。
- **补漏结果：无漏项**，本任务无需改动鉴权代码。
