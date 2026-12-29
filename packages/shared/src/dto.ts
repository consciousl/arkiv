/**
 * 前后端共享 DTO（附录 D 接口清单 / §5.5 相关接口边界）。
 *
 * 仅定义需求已明确的通用形状；各业务模块的具体请求/响应字段在对应任务
 * （T-3.x / T-5.x / T-8.x）中补充，并保持与本文同步。
 */
import type { FileCategory } from './file-types';

export type DbState = 'up' | 'down';

/** GET /health（无统一响应包装，供运维直接探测） */
export interface HealthStatus {
  app: 'ok';
  db: DbState;
}

export function isHealthStatus(value: unknown): value is HealthStatus {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<HealthStatus>;
  return candidate.app === 'ok' && (candidate.db === 'up' || candidate.db === 'down');
}

export interface PageQuery {
  page: number;
  pageSize: number;
}

export interface PageResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

/** POST /api/auth/login 请求与响应（T-3.2 / FR-01 / 附录 D） */
export interface LoginRequest {
  username: string;
  password: string;
}

export interface AuthUser {
  id: string;
  username: string;
  role: 'SUPER_ADMIN' | 'SUB_ADMIN';
  mustChangePassword: boolean;
}

export interface LoginResult {
  user: AuthUser;
}

/** GET /api/auth/me 响应（T-3.4 / FR-02） */
export type MeResult = LoginResult;

/** POST /api/auth/change-password 请求与响应（T-3.6 / FR-06） */
export interface ChangePasswordRequest {
  oldPassword: string;
  newPassword: string;
  confirmPassword: string;
}

export interface ChangePasswordResult {
  changed: true;
}

/** 子管理员管理（T-3.7 / FR-05 / 附录 D） */
export interface AdminUserItem {
  id: string;
  username: string;
  role: 'SUPER_ADMIN' | 'SUB_ADMIN';
  status: 'ACTIVE' | 'DISABLED';
  mustChangePassword: boolean;
  lastLoginAt: string | null;
  createdAt: string;
}

export interface AdminUserListQuery {
  page: number;
  pageSize: number;
  keyword?: string;
  status?: 'ACTIVE' | 'DISABLED';
}

export type AdminUserListResult = PageResult<AdminUserItem>;

export interface CreateAdminUserRequest {
  username: string;
  /** 可选自定义初始密码；留空由服务端生成合规随机密码 */
  initialPassword?: string;
}

export interface CreateAdminUserResult {
  user: AdminUserItem;
  /** 仅在创建响应中返回一次，不落日志 */
  initialPassword: string;
}

export interface UpdateUserStatusRequest {
  status: 'ACTIVE' | 'DISABLED';
}

export interface ResetPasswordResult {
  user: AdminUserItem;
  /** 仅在重置响应中返回一次，不落日志 */
  initialPassword: string;
}

/** DELETE /api/admin/users/:id?force= 响应（超管删除子管理员） */
export interface DeleteAdminUserResult {
  deleted: true;
  user: { id: string; username: string };
  /** 被删除账号名下的资源数（force=true 时已连同资源与物理文件清理） */
  resourceCount: number;
  /** 被删除账号名下的上传任务数（force=true 时已清理任务与临时分片目录） */
  uploadTaskCount: number;
  /** 是否以强制模式删除（存在资源或上传任务时必须 force=true） */
  forced: boolean;
}

/** DELETE /api/admin/users/:id 未带 force 但目标仍有数据时的 409 业务明细 */
export interface DeleteAdminUserConflictDetail {
  requiresForce: true;
  resourceCount: number;
  uploadTaskCount: number;
}

/** POST /api/uploads/direct 响应（T-4.3 / FR-14/15/16）：不暴露磁盘相对路径 */
export interface DirectUploadResult {
  id: string;
  originalName: string;
  extension: string;
  mime: string;
  size: number;
  sha256: string;
  fileKey: string;
  storedName: string;
  remark: string;
  uploaderId: string;
  createdAt: string;
  /** 命中同一上传者已有 file_key 时秒传返回已有资源，不重复落库（FR-18） */
  instantUpload: boolean;
}

/** GET /api/uploads/config 响应（T-4.1 / FR-10 / FR-70）：前后端上传限制同源 */
export interface UploadConfigResult {
  /** 配置化扩展名白名单（小写，含点号） */
  allowedExtensions: string[];
  /** 直接用于 input[type=file] 的 accept 属性 */
  accept: string;
  /** 面向用户的中文允许格式说明 */
  allowedExtensionsHint: string;
  maxFileSizeBytes: number;
  chunkThresholdBytes: number;
  chunkSizeBytes: number;
  chunkConcurrency: number;
  /** 单片失败最大重试次数（不含首次尝试，T-6.5 / FR-86） */
  chunkRetryTimes: number;
}

export function isUploadConfigResult(value: unknown): value is UploadConfigResult {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<UploadConfigResult>;
  return (
    Array.isArray(candidate.allowedExtensions) &&
    candidate.allowedExtensions.length > 0 &&
    candidate.allowedExtensions.every((ext) => typeof ext === 'string') &&
    typeof candidate.accept === 'string' &&
    typeof candidate.allowedExtensionsHint === 'string' &&
    typeof candidate.maxFileSizeBytes === 'number' &&
    typeof candidate.chunkThresholdBytes === 'number' &&
    typeof candidate.chunkSizeBytes === 'number' &&
    typeof candidate.chunkConcurrency === 'number' &&
    typeof candidate.chunkRetryTimes === 'number'
  );
}

/** 上传任务状态（T-5.1 / §5.4）：与 Prisma UploadTaskStatus 枚举同名，前后端共用 */
export const UPLOAD_TASK_STATUS = {
  INIT: 'INIT',
  UPLOADING: 'UPLOADING',
  MERGING: 'MERGING',
  COMPLETED: 'COMPLETED',
  CANCELLED: 'CANCELLED',
  EXPIRED: 'EXPIRED',
} as const;

export type UploadTaskStatus = (typeof UPLOAD_TASK_STATUS)[keyof typeof UPLOAD_TASK_STATUS];

/** 分片初始化请求（FR-80 / §5.5） */
export interface UploadInitRequest {
  fileKey: string;
  name: string;
  size: number;
  mime: string;
  /** 文件最后修改时间（毫秒，参与 file_key 计算；省略记 0） */
  lastModified?: number;
  chunkSize: number;
  totalChunks: number;
  chunkHashes: string[];
}

/** 分片初始化 / 续传查询响应（FR-80 / FR-82 / §5.5） */
export interface UploadInitResult {
  /** canInstantUpload 为 true 时为空字符串（未创建上传任务） */
  uploadId: string;
  uploadedChunkIndexes: number[];
  canInstantUpload: boolean;
  /** canInstantUpload 为 true 时为空字符串 */
  expiresAt: string;
  /** 任务当前状态；canInstantUpload 为 true 时为 INSTANT */
  status: UploadTaskStatus | 'INSTANT';
  /** 秒传命中的已有资源信息（仅 canInstantUpload 为 true 时提供） */
  resource?: DirectUploadResult;
}

export interface UploadProgressResult {
  uploadId: string;
  status: UploadTaskStatus;
  uploadedChunkIndexes: number[];
  expiresAt: string;
  totalChunks: number;
}

export interface UploadChunkResult {
  uploadId: string;
  index: number;
  accepted: boolean;
}

export interface UploadMergeRequest {
  uploadId: string;
  fileHash: string;
  remark?: string;
}

/** 错误码 CHUNK_MISSING 时 data 附带的缺失分片索引（T-5.7 / FR-83） */
export interface ChunkMissingDetail {
  missingChunkIndexes: number[];
}

/** POST /api/uploads/:upload_id/merge 响应（T-5.7 / T-5.8 / FR-83） */
export interface UploadMergeResult {
  uploadId: string;
  /** 按序流式拼接写入的最终文件字节数 */
  size: number;
  /** 拼接过程实时计算的整文件 SHA-256（已与 file_key 比对） */
  sha256: string;
  /** 事务落库生成的资源记录（T-5.8 起提供） */
  resource: DirectUploadResult;
}

export interface UploadCancelResult {
  uploadId: string;
  cancelled: boolean;
}

/** 资源列表项（T-8.1 / FR-20 / §4.3）：不暴露磁盘存储路径与内部摘要 */
export interface ResourceListItem {
  id: string;
  originalName: string;
  /** 由扩展名映射的文件类型分类，供前端类型图标与筛选使用 */
  category: FileCategory | 'OTHER';
  extension: string;
  mime: string;
  size: number;
  uploaderId: string;
  uploaderName: string;
  createdAt: string;
  remark: string;
  /** 按当前登录者角色与归属计算的可用操作（前端隐藏不算权限控制） */
  actions: {
    preview: boolean;
    download: boolean;
    delete: boolean;
  };
}

/** GET /api/resources 查询与响应（T-8.1～T-8.3 / FR-20 / FR-21 / §6.1 分页） */
export interface ResourceListQuery {
  /** 传统页码（默认 1）；深分页推荐改用 cursor */
  page?: number;
  pageSize: number;
  /** 不透明游标（base64url 编码的排序键），与 page 互斥时优先 */
  cursor?: string;
  /** 文件类型分类筛选（FR-21） */
  category?: FileCategory | 'OTHER';
  /** 上传者用户 ID 筛选（FR-21） */
  uploaderId?: string;
  /** 上传时间范围（含端点，ISO 8601，FR-21 / created_at 索引） */
  from?: string;
  to?: string;
  /** 文件名 / 备注关键字模糊搜索（FR-22） */
  keyword?: string;
  /** 排序字段（FR-23，默认 createdAt） */
  sortBy?: ResourceSortBy;
  /** 排序方向（默认 desc） */
  order?: ResourceSortOrder;
}

export type ResourceSortBy = 'createdAt' | 'originalName' | 'size';
export type ResourceSortOrder = 'asc' | 'desc';

/** 预览类型判定（T-9.1 / FR-30～FR-36）：unsupported 走「暂无预览，可下载源文件」 */
export type PreviewType = 'pdf' | 'image' | 'video' | 'text' | 'unsupported';

/** GET /api/resources/:id/preview 响应（T-9.1 / FR-38 / FR-41） */
export interface ResourcePreviewInfo {
  id: string;
  originalName: string;
  extension: string;
  mime: string;
  size: number;
  uploaderId: string;
  uploaderName: string;
  createdAt: string;
  remark: string;
  previewType: PreviewType;
  /** 鉴权流式内容接口；不暴露静态存储 URL */
  contentUrl: string;
  actions: {
    preview: boolean;
    download: boolean;
    delete: boolean;
  };
}

/** GET /api/resources/uploaders 响应（T-8.3 / FR-21 上传者下拉） */
export interface ResourceUploaderItem {
  id: string;
  username: string;
}

export interface ResourceListResult {
  items: ResourceListItem[];
  total: number;
  pageSize: number;
  /** 下一页游标；hasMore 为 false 时为 null */
  nextCursor: string | null;
  hasMore: boolean;
  /** offset 模式返回当前页码；游标模式不返回 */
  page?: number;
}

/** GET /api/audit/logs 单条操作日志（T-12.2 / T-12.3 / FR-61 / FR-62） */
export interface AuditLogItem {
  id: string;
  createdAt: string;
  userId: string | null;
  actor: string | null;
  action: string;
  resourceName: string | null;
  ip: string | null;
  result: 'SUCCESS' | 'FAIL';
  detail: string | null;
}

/** 仅超管只读查询的操作日志分页结果 */
export interface AuditLogListResult {
  items: AuditLogItem[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
}
