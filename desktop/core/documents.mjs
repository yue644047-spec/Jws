import { existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const requireHere = createRequire(import.meta.url);
const MAX_BYTES = 500_000;
const MAX_TEXT = 100_000;

// Reuse the libraries already installed with this workbench's DSH kernel if
// they are not installed directly beside Jws. Never load code from the upload.
function packageRoot(name, kernelRoot) {
  for (const base of [import.meta.dirname, kernelRoot, join(kernelRoot, 'apps', 'desktop')]) {
    try { return requireHere.resolve(name + '/package.json', { paths: [base] }).replace(/[\\/]package\.json$/, ''); } catch { /* Try the next known dependency root. */ }
  }
  const store = join(kernelRoot, 'node_modules', '.pnpm');
  try {
    for (const entry of readdirSync(store).filter(value => value.startsWith(name + '@')).sort().reverse()) {
      const candidate = join(store, entry, 'node_modules', name);
      if (existsSync(join(candidate, 'package.json'))) return candidate;
    }
  } catch { /* The optional parser is unavailable. */ }
  return null;
}

export async function parseInputDocument(input, kernelRoot) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('需求文档格式不正确');
  const { name, base64 } = input;
  if (typeof name !== 'string' || !name.trim() || name.length > 200 || /[\\/\x00-\x1f]/.test(name)) throw new Error('需求文档名称无效');
  const ext = extname(name).toLowerCase();
  if (!['.md', '.markdown', '.txt', '.docx', '.pdf'].includes(ext)) throw new Error('请选择 Markdown、TXT、Word（.docx）或 PDF 文档');
  if (typeof base64 !== 'string' || !base64 || base64.length > Math.ceil(MAX_BYTES / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)) throw new Error('需求文档为空或超过 500 KB');
  const bytes = Buffer.from(base64, 'base64');
  if (!bytes.length || bytes.length > MAX_BYTES) throw new Error('需求文档为空或超过 500 KB');
  let content;
  if (['.md', '.markdown', '.txt'].includes(ext)) {
    try { content = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw new Error('文本文件不是有效 UTF-8，请转换编码后重试'); }
  } else if (ext === '.docx') {
    const root = packageRoot('mammoth', kernelRoot);
    if (!root) throw new Error('未找到 Word 文档解析组件，请先安装 DeepSeek Harness 的依赖');
    try { content = (await requireHere(join(root, 'lib', 'index.js')).extractRawText({ buffer: bytes })).value; }
    catch { throw new Error('无法读取 Word 文档，请检查文件是否损坏或加密'); }
  } else {
    const root = packageRoot('pdfjs-dist', kernelRoot);
    if (!root) throw new Error('未找到 PDF 文档解析组件，请先安装 DeepSeek Harness 的依赖');
    let document, loading;
    try {
      const pdf = await import(pathToFileURL(join(root, 'legacy', 'build', 'pdf.mjs')).href);
      loading = pdf.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, useSystemFonts: true });
      document = await loading.promise;
      if (document.numPages > 100) throw new Error('PDF 超过 100 页');
      const pages = [];
      for (let i = 1; i <= document.numPages; i++) {
        const page = await document.getPage(i);
        const text = await page.getTextContent();
        pages.push(text.items.map(item => (typeof item.str === 'string' ? item.str : '') + (item.hasEOL ? '\n' : ' ')).join('').trim());
        if (pages.reduce((sum, value) => sum + value.length, 0) > MAX_TEXT) throw new Error('需求文档超过 100000 字');
      }
      content = pages.join('\n\n');
    } catch (error) {
      if (/超过 (?:100 页|100000 字)/.test(error?.message ?? '')) throw error;
      throw new Error('无法读取 PDF，请检查文件是否损坏或加密');
    } finally { await loading?.destroy(); }
  }
  if (typeof content !== 'string' || !content.trim()) throw new Error(ext === '.pdf' ? 'PDF 没有可提取的文字；扫描件请先转换为文本' : '需求文档没有可读取的文字');
  if (content.length > MAX_TEXT) throw new Error('需求文档超过 100000 字');
  return { name, content: content.trim() };
}
