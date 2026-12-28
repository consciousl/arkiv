import type { ResourcePreviewInfo } from '@arkiv/shared';

/** 预览组件统一入参（T-9.2）：由预览容器注入元信息与列表导航能力 */
export interface PreviewViewerProps {
  info: ResourcePreviewInfo;
  /** 当前列表/筛选结果中的资源 id 顺序 */
  siblingIds: string[];
  /** 当前资源在 siblingIds 中的位置 */
  index: number;
  /** 跳转到指定资源 */
  goTo: (id: string) => void;
  /** 按偏移量切换上一项/下一项 */
  goSibling: (delta: number) => void;
}
