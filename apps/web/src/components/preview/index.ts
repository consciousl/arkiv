import type { PreviewType } from '@arkiv/shared';
import type { ComponentType } from 'react';
import ImagePreview from './ImagePreview';
import PdfPreview from './PdfPreview';
import TextPreview from './TextPreview';
import UnsupportedPreview from './UnsupportedPreview';
import VideoPreview from './VideoPreview';
import type { PreviewViewerProps } from './types';

export type { PreviewViewerProps } from './types';

/** 格式分发表（T-9.2 / FR-36）：previewType 决定唯一渲染组件，未知类型兜底无预览 */
export const PREVIEW_VIEWERS: Record<PreviewType, ComponentType<PreviewViewerProps>> = {
  pdf: PdfPreview,
  image: ImagePreview,
  video: VideoPreview,
  text: TextPreview,
  unsupported: UnsupportedPreview,
};

export function resolvePreviewViewer(type: string): ComponentType<PreviewViewerProps> {
  return PREVIEW_VIEWERS[type as PreviewType] ?? UnsupportedPreview;
}
