#!/usr/bin/env node
/**
 * T-13.9 兼容性与提示文案打磨走查探针（§6.6 / §8）
 *
 * 三部分：
 * 1. 基础中文与兼容配置：index.html lang=zh-CN、AntD 中文 locale、无 v6 弃用属性
 *    （Alert.message / Space.direction）
 * 2. 主要页面与关键状态的中文提示静态走查：登录/列表/上传（格式、大小、进度、断网暂停、
 *    续传提示、放弃取消）/预览各格式/改密/账号管理/操作日志/404/健康状态，
 *    确认无英文、空白或无提示状态
 * 3. 真实浏览器冒烟：用本机 Edge/Chrome 无头模式加载构建产物（需先 `npm run build -w @arkiv/web`），
 *    验证 Chromium 最近版本可正常引导并渲染中文登录页、未登录访问受保护路由跳回登录页
 *
 * 用法：`npm run build -w @arkiv/web && node scripts/probe-ux-copy.mjs`
 * 可用 `BROWSER_PATH` 指定浏览器可执行文件；未发现浏览器时真实浏览器冒烟记为跳过。
 */
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WEB_SRC = join(ROOT, 'apps', 'web', 'src');
const WEB_DIST = join(ROOT, 'apps', 'web', 'dist');

const failures = [];
function assert(cond, label) {
  if (cond) console.log(`OK  ${label}`);
  else {
    console.error(`FAIL ${label}`);
    failures.push(label);
  }
}

function walkFiles(dir, filter = () => true) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, filter));
    else if (filter(full)) out.push(full);
  }
  return out;
}

const readWeb = (rel) => readFileSync(join(WEB_SRC, rel), 'utf8');

// ---------------------------------------------------------------------------
// 1. 基础中文与兼容配置
// ---------------------------------------------------------------------------
console.log('\n== 1. 中文界面基础与 AntD 6 兼容配置 ==');
const indexHtml = readFileSync(join(ROOT, 'apps', 'web', 'index.html'), 'utf8');
assert(
  /<html\s+lang="zh-CN"/.test(indexHtml) && /<title>Arkiv 资源管理系统<\/title>/.test(indexHtml),
  'index.html 声明 lang="zh-CN" 且标题为中文「Arkiv 资源管理系统」',
);
const mainTsx = readWeb('main.tsx');
assert(
  /from 'antd\/locale\/zh_CN'/.test(mainTsx) && /<ConfigProvider\s+locale=\{zhCN\}>/.test(mainTsx),
  'ConfigProvider 使用 AntD 中文语言包 zhCN（分页/日期/空状态等内置文案为中文）',
);

const tsxFiles = walkFiles(WEB_SRC, (file) => file.endsWith('.tsx'));
const deprecatedHits = [];
for (const file of tsxFiles) {
  const text = readFileSync(file, 'utf8');
  if (/\bmessage\s*=/.test(text)) deprecatedHits.push(`${file.replace(/\\/g, '/')}: Alert.message`);
  if (/\bdirection\s*=\s*"/.test(text)) {
    deprecatedHits.push(`${file.replace(/\\/g, '/')}: Space.direction`);
  }
}
assert(
  deprecatedHits.length === 0,
  `无 AntD 6 弃用属性（Alert.message / Space.direction）：${deprecatedHits.join('；') || '无'}`,
);

// ---------------------------------------------------------------------------
// 2. 主要页面与关键状态中文提示走查
// ---------------------------------------------------------------------------
console.log('\n== 2. 主要页面与关键状态中文提示走查 ==');
const COPY_SECTIONS = [
  {
    name: '登录页（含失败提示与输入引导）',
    file: 'pages/LoginPage.tsx',
    phrases: [
      '登录 Arkiv 资源管理系统',
      '请使用管理员分配的账号登录',
      '请输入账号',
      '请输入密码',
      '登录失败，请稍后重试',
      '登录',
    ],
  },
  {
    name: '路由守卫（会话校验中不空白）',
    file: 'router/RequireAuth.tsx',
    phrases: ['正在验证登录状态…'],
  },
  {
    name: '资源列表页（空状态/失败重试/筛选/删除确认）',
    file: 'pages/ResourcesPage.tsx',
    phrases: [
      '资源列表',
      '搜索文件名或备注',
      '全部类型',
      '全部上传者',
      '上传者列表加载失败',
      '重置筛选',
      '资源列表加载失败',
      '重试',
      '暂无资源，试试调整筛选条件或上传文件',
      '本次会话暂无上传记录',
      '删除后不可恢复',
      '批量删除',
      '仅超级管理员或资源上传者可删除',
      '保留',
    ],
  },
  {
    name: '上传面板（格式/大小限制、进度、断网暂停、续传状态、取消确认）',
    file: 'components/upload/UploadPanel.tsx',
    phrases: [
      '上传文件',
      '上传配置加载失败',
      '备注（可选）',
      '点击选择文件，或将文件拖拽到此处',
      '单文件上限',
      '选择文件',
      '上传队列',
      '暂无上传任务',
      '清空已完成',
      '正在识别文件',
      '正在计算分片摘要',
      '正在检查续传',
      '发现未完成任务，已上传',
      '是否继续？',
      '继续上传',
      '放弃并取消',
      '放弃后将取消服务端未完成任务并清除已上传分片',
      '网络已断开，已暂停上传',
      '恢复网络后自动继续',
      '点击「继续」恢复',
      '正在上传分片',
      '全部分片已上传，等待合并完成',
      '上传成功（分片合并）',
      '命中已有文件，秒传完成',
      '取消后已上传的分片将全部清除且不可恢复',
      '重试',
      '移除',
    ],
  },
  {
    name: '上传格式与分流上限提示',
    file: 'components/upload/UploadFormatHint.tsx',
    phrases: [
      '上传格式配置加载失败',
      '支持格式：',
      '仅允许上述扩展名；服务端同时校验 MIME 与文件内容头，伪装格式会被拒绝。',
    ],
  },
  {
    name: '上传策略提示（直传阈值/分片大小/并发/单文件上限）',
    file: 'components/upload/UploadStrategyHint.tsx',
    phrases: ['单文件 ≤', '自动分片', '每片', '并发', '单文件上限'],
  },
  {
    name: '上传失败原因与可操作建议（格式/大小/限流/登录失效/网络）',
    file: 'components/upload/upload-errors.ts',
    phrases: [
      '超过单文件上限',
      '当前支持：',
      '上传过于频繁，请稍后再试',
      '登录已失效，请重新登录后再上传',
      '上传请求被安全策略拒绝，请刷新页面后重试',
      '上传失败，请点击「重试」；若持续失败请检查文件是否损坏',
    ],
  },
  {
    name: '选文件时的即时格式/大小校验提示',
    file: 'components/upload/upload-queue.ts',
    phrases: [
      '不支持的文件类型',
      '请另存为上述格式后再上传',
      '上传配置尚未加载，请稍后重新选择文件',
    ],
  },
  {
    name: '预览容器（加载/失败重试/上一项下一项/下载源文件）',
    file: 'pages/PreviewPage.tsx',
    phrases: [
      '返回列表',
      '上一项',
      '下一项',
      '正在加载预览信息…',
      '预览加载失败',
      '重试',
      '在线预览',
    ],
  },
  {
    name: 'PDF/图片/视频/文本/不支持格式预览的中文状态提示',
    file: 'components/preview',
    phrasesByFile: {
      'components/preview/PdfPreview.tsx': [
        '上一页',
        '下一页',
        '跳转',
        'PDF 预览失败',
        '正在加载 PDF…',
        '正在渲染页面…',
      ],
      'components/preview/ImagePreview.tsx': [
        '上一张',
        '下一张',
        '适应窗口',
        '图片加载失败',
        '图片读取失败，可重试或下载源文件',
      ],
      'components/preview/VideoPreview.tsx': [
        '仅 .mp4 / .webm 承诺可播',
        '视频加载失败',
        '浏览器无法解码该视频，请下载源文件查看',
      ],
      'components/preview/TextPreview.tsx': [
        '正在加载文本…',
        '文本加载失败',
        '仅预览前',
        '完整内容请下载源文件查看',
        '表格仅展示前',
      ],
      'components/preview/UnsupportedPreview.tsx': ['暂无预览，可下载源文件', '无预览组件'],
      'components/preview/PreviewDownloadButton.tsx': ['下载源文件'],
    },
    phrases: [],
  },
  {
    name: '修改密码页（具体规则、二次确认与失败提示）',
    file: 'pages/ChangePasswordPage.tsx',
    phrases: [
      '修改密码',
      '新密码须为 8～128 位',
      '至少包含大写字母、小写字母、数字、特殊字符中的三类',
      '不能包含空白字符或账号名',
      '两次输入的新密码不一致',
      '确认修改密码？',
      '确认修改',
      '密码已修改，其他设备的登录会话已失效。',
      '修改密码失败，请稍后重试',
    ],
  },
  {
    name: '账号管理页（权限提示、空状态、初始密码规则、二次确认、弹窗内失败提示）',
    file: 'pages/AdminUsersPage.tsx',
    phrases: [
      '子管理员管理',
      '无权限访问账号管理',
      '暂无符合条件的账号，可调整筛选条件或新建子管理员',
      '新建子管理员',
      '初始密码（可选）',
      '留空自动生成',
      '如填写须为 8～128 位',
      '创建成功后仅显示一次',
      '确认停用账号',
      '确认启用账号',
      '确认重置',
      '仅显示一次，请妥善转交',
      '创建账号失败，请稍后重试',
      '操作失败，请稍后重试',
    ],
  },
  {
    name: '操作日志页（权限提示、筛选、空状态、中文事件文案）',
    file: 'pages/AuditLogsPage.tsx',
    phrases: [
      '操作日志',
      '仅超级管理员可查看系统操作日志。',
      '暂无操作日志，试试调整筛选条件',
      '加载操作日志失败，请稍后重试',
      '登录成功',
      '登录失败',
      '登出',
      '修改密码',
      '创建子管理员',
      '停用/启用子管理员',
      '重置子管理员密码',
      '上传完成',
      '下载成功',
      '下载失败',
      '删除资源',
    ],
  },
  {
    name: '全局布局、404 页与健康状态徽标',
    file: 'components/layout/MainLayout.tsx',
    phrases: [
      'Arkiv 资源管理系统',
      '资源列表',
      '修改密码',
      '账号管理',
      '操作日志',
      '当前用户：',
      '超级管理员',
      '子管理员',
      '登出',
    ],
    extraFiles: {
      'pages/NotFoundPage.tsx': ['页面不存在', '请检查地址，或返回资源列表。', '返回资源列表'],
      'components/HealthStatusBadge.tsx': [
        '后端连接中…',
        '后端不可达',
        '后端正常 · 数据库未连接',
        '后端正常 · 数据库已连接',
      ],
      'components/auth/ChangePasswordNotice.tsx': [
        '当前账号仍在使用初始密码，请尽快修改密码以保障账号安全。',
        '立即修改',
      ],
    },
  },
];

for (const section of COPY_SECTIONS) {
  const missing = [];
  const checkFile = (rel, phrases) => {
    // 归一化空白：Prettier 可能把一段中文提示折成多行 JSX 文本，比较时去掉空白与换行
    const normalized = readWeb(rel).replace(/\s+/g, '');
    for (const phrase of phrases) {
      if (!normalized.includes(phrase.replace(/\s+/g, '')))
        missing.push(`${rel} 缺少「${phrase}」`);
    }
  };
  if (section.file.endsWith('.tsx') || section.file.endsWith('.ts')) {
    checkFile(section.file, section.phrases);
  }
  if (section.phrasesByFile) {
    for (const [rel, phrases] of Object.entries(section.phrasesByFile)) checkFile(rel, phrases);
  }
  if (section.extraFiles) {
    for (const [rel, phrases] of Object.entries(section.extraFiles)) checkFile(rel, phrases);
  }
  assert(
    missing.length === 0,
    `${section.name}：${missing.length === 0 ? '文案齐全' : missing.join('；')}`,
  );
}

// ---------------------------------------------------------------------------
// 3. 真实浏览器冒烟（构建产物）
// ---------------------------------------------------------------------------
console.log('\n== 3. 真实浏览器（Edge/Chrome）加载构建产物冒烟 ==');

function findBrowser() {
  const candidates = [];
  if (process.env.BROWSER_PATH) candidates.push(process.env.BROWSER_PATH);
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles ?? 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA ?? '';
    candidates.push(
      join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    );
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/microsoft-edge', '/usr/bin/chromium');
  }
  return candidates.find((candidate) => candidate && existsSync(candidate)) ?? null;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};

function startDistServer() {
  return new Promise((resolveServer, rejectServer) => {
    const server = createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/');
      // 静态托管构建产物：非静态文件路径（含 SPA 路由与未接后端的 /api 请求）一律回退 index.html，
      // 前端请求 /api/auth/me 收到非 JSON 响应后按未登录处理，由路由守卫客户端跳转登录页
      const candidate = join(WEB_DIST, urlPath === '/' ? 'index.html' : urlPath);
      const file =
        existsSync(candidate) && !urlPath.startsWith('/api/')
          ? candidate
          : join(WEB_DIST, 'index.html');
      const content = readFileSync(file);
      res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' });
      res.end(content);
    });
    server.once('error', rejectServer);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolveServer({ server, port: address.port });
    });
  });
}

async function dumpDom(browser, url, profileDir) {
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-default-apps',
    `--user-data-dir=${profileDir}`,
    '--virtual-time-budget=8000',
    '--dump-dom',
    url,
  ];
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { stdout } = await execFileAsync(browser, args, {
        timeout: 60000,
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
      });
      return String(stdout);
    } catch (err) {
      const stderr = String(err?.stderr ?? '');
      lastError = new Error(
        `${err.message.split('\n')[0]}（exit=${err.code ?? '?'}，stderr 摘要：${stderr.slice(-300)}）`,
      );
    }
  }
  throw lastError;
}

if (!existsSync(join(WEB_DIST, 'index.html'))) {
  assert(false, '构建产物 apps/web/dist/index.html 存在（请先执行 npm run build -w @arkiv/web）');
} else {
  const browser = findBrowser();
  if (!browser) {
    console.log(
      'SKIP 未发现本机 Edge/Chrome，跳过真实浏览器冒烟（可用 BROWSER_PATH 指定浏览器路径）',
    );
  } else {
    console.log(`使用浏览器：${browser}`);
    const profileDir = join(tmpdir(), `arkiv-ux-probe-${Date.now()}-${process.pid}`);
    let server;
    try {
      const started = await startDistServer();
      server = started.server;
      const base = `http://127.0.0.1:${started.port}`;

      const loginDom = await dumpDom(browser, `${base}/login`, join(profileDir, 'login'));
      assert(
        /<html[^>]*lang="zh-CN"/.test(loginDom) &&
          loginDom.includes('登录 Arkiv 资源管理系统') &&
          loginDom.includes('请输入账号') &&
          loginDom.includes('请输入密码'),
        'Chromium 无头浏览器加载构建产物：/login 渲染中文登录表单（页面语言 zh-CN）',
      );
      assert(
        !/id="root"\s*>\s*<\/div>/.test(loginDom) && loginDom.length > 2000,
        `登录页由前端脚本挂载渲染（DOM 长度 ${loginDom.length}）`,
      );

      const protectedDom = await dumpDom(
        browser,
        `${base}/resources`,
        join(profileDir, 'resources'),
      );
      assert(
        protectedDom.includes('登录 Arkiv 资源管理系统') &&
          protectedDom.includes('请使用管理员分配的账号登录'),
        '未登录访问 /resources：受保护路由跳回登录页并展示中文提示',
      );
    } catch (err) {
      assert(false, `真实浏览器冒烟执行失败：${err.message}`);
    } finally {
      if (server) await new Promise((resolveClose) => server.close(resolveClose));
      try {
        rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        // 浏览器临时配置目录位于系统临时目录，删除失败不影响仓库巡检
      }
    }
  }
}

if (failures.length) {
  console.error(`\nT-13.9 兼容性与提示文案走查未通过：${failures.length} 项`);
  for (const failure of failures) console.error(` - ${failure}`);
  process.exitCode = 1;
} else {
  console.log('\nT-13.9 兼容性与提示文案走查全部通过。');
}
