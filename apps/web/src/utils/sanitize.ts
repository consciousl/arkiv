/**
 * XSS 防护工具（T-2.6 / §6.2）：
 * - escapeHtml：纯文本输出转义（文件名、备注、日志展示等）
 * - renderMarkdownSafe：Markdown 渲染后统一经 DOMPurify 消毒，禁止脚本/事件属性/外链 javascript:
 * 预览组件（T-9.6）须使用本工具，不得直接把 raw HTML 注入页面。
 */
import DOMPurify from 'dompurify';
import { marked } from 'marked';

type PurifyInstance = {
  isSupported?: boolean;
  sanitize: (html: string, config: Record<string, unknown>) => string;
};
const input = DOMPurify as unknown as PurifyInstance | ((win?: unknown) => PurifyInstance);
/** 浏览器中是实例；SSR/Node 测试环境中是接受 window 的工厂函数 */
const purify: PurifyInstance =
  typeof (input as PurifyInstance).sanitize === 'function'
    ? (input as PurifyInstance)
    : (input as (win?: unknown) => PurifyInstance)(
        typeof window === 'undefined' ? undefined : window,
      );

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const ALLOWED_TAGS = [
  'p',
  'br',
  'hr',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'strong',
  'em',
  'del',
  'blockquote',
  'ul',
  'ol',
  'li',
  'code',
  'pre',
  'a',
  'img',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
];

const ALLOWED_ATTR = ['href', 'title', 'alt', 'src', 'align', 'class'];

export function sanitizeHtml(html: string): string {
  // 无可用 DOM 时 fail-closed，绝不原样输出未消毒 HTML
  if (purify.isSupported === false || typeof purify.sanitize !== 'function') return '';
  return purify.sanitize(html, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    ALLOW_DATA_ATTR: false,
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'svg'],
    FORBID_ATTR: ['style', 'onerror', 'onload', 'onclick'],
  });
}

export function renderMarkdownSafe(markdown: string): string {
  const raw = marked.parse(markdown, { async: false, gfm: true, breaks: false });
  return sanitizeHtml(typeof raw === 'string' ? raw : '');
}
