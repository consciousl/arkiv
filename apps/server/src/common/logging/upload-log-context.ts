/**
 * 上传任务链路日志上下文提取（T-5.10 / §5.4 统一结构化日志）：
 * 从请求路径中提取 upload_id，绑定到 requestId 子 logger，
 * 使 http.request / http.slow_request / http.exception 与业务事件均可按 upload_id 检索。
 * 仅 4 个带 :upload_id 的分片接口适用；POST /uploads/init 在响应成功后才产生 upload_id，
 * 由 UploadInitService 的 `upload.init` 事件绑定。
 */
const UPLOAD_TASK_SUFFIX = /^([A-Za-z0-9_-]{8,64})\/(?:progress|chunks|merge|cancel)(?:\/|$)/;

export function extractUploadIdFromRequestPath(path: string, apiPrefix: string): string | null {
  const prefix = `/${apiPrefix.replace(/^\/+|\/+$/g, '')}/uploads/`;
  if (!path.startsWith(prefix)) return null;
  const match = UPLOAD_TASK_SUFFIX.exec(path.slice(prefix.length));
  return match ? match[1] : null;
}
