import { existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AttachedDocument } from './types.ts';

const requireHere = createRequire(import.meta.url);
const MAX_BYTES = 500_000;
const MAX_TEXT = 100_000;
/** 图片单独放宽到 4 MB，并保留原始 base64 供多模态模型直接读取。 */
const MAX_IMAGE_BYTES = 4_000_000;
const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.gif'] as const;
const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

/** 校验图片魔数，避免把任意二进制文件伪装成图片送进多模态接口。 */
function sniffImageMime(bytes: Buffer, expected: string): boolean {
  const head = bytes.subarray(0, 12);
  if (expected === 'image/png') {
    return head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
  }
  if (expected === 'image/jpeg') {
    return head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  }
  if (expected === 'image/gif') {
    return head.length >= 6 && head.subarray(0, 3).toString('latin1') === 'GIF';
  }
  if (expected === 'image/webp') {
    return head.length >= 12 && head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP';
  }
  return false;
}

function findPackageRoot(pkgName: string, searchBases: readonly string[]): string | null {
  for (const base of searchBases) {
    try {
      return requireHere.resolve(`${pkgName}/package.json`, { paths: [base] }).replace(/[\\/]package\.json$/, '');
    } catch { /* try next */ }
    const pnpmStore = join(base, 'node_modules', '.pnpm');
    if (existsSync(pnpmStore)) {
      try {
        for (const entry of readdirSync(pnpmStore).filter(v => v.startsWith(`${pkgName}@`)).sort().reverse()) {
          const candidate = join(pnpmStore, entry, 'node_modules', pkgName);
          if (existsSync(join(candidate, 'package.json'))) return candidate;
        }
      } catch { /* ignore unreadable store */ }
    }
  }
  return null;
}

export async function parseInputDocument(
  input: unknown,
  searchBases: readonly string[],
): Promise<AttachedDocument> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('需求文档格式不正确');
  }
  const { name, base64 } = input as { name?: unknown; base64?: unknown };
  if (typeof name !== 'string' || !name.trim() || name.length > 200 || /[\\/\x00-\x1f]/.test(name)) {
    throw new Error('需求文档名称无效');
  }
  const ext = extname(name).toLowerCase();
  const isImage = (IMAGE_EXTS as readonly string[]).includes(ext);
  if (!isImage && !['.md', '.markdown', '.txt', '.json', '.csv', '.docx', '.pdf'].includes(ext)) {
    throw new Error('仅支持 Markdown、TXT、JSON、CSV、Word (.docx)、PDF 或图片 (PNG/JPG/WEBP/GIF)');
  }
  const byteLimit = isImage ? MAX_IMAGE_BYTES : MAX_BYTES;
  const sizeHint = isImage ? '4 MB' : '500 KB';
  if (
    typeof base64 !== 'string' ||
    !base64 ||
    base64.length > Math.ceil(byteLimit / 3) * 4 + 4 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)
  ) {
    throw new Error(`需求文档为空或超过 ${sizeHint}`);
  }
  const bytes = Buffer.from(base64, 'base64');
  if (!bytes.length || bytes.length > byteLimit) {
    throw new Error(`需求文档为空或超过 ${sizeHint}`);
  }

  if (isImage) {
    const mime = IMAGE_MIME[ext]!;
    if (!sniffImageMime(bytes, mime)) {
      throw new Error('图片内容与扩展名不匹配，请确认文件未损坏');
    }
    return {
      name: name.trim(),
      content: '',
      characters: 0,
      kind: 'image',
      mime,
      base64,
      bytes: bytes.length,
    };
  }

  let content = '';
  if (['.md', '.markdown', '.txt', '.json', '.csv'].includes(ext)) {
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new Error('文本文件不是有效 UTF-8，请转换编码后重试');
    }
  } else if (ext === '.docx') {
    const pkgRoot = findPackageRoot('mammoth', searchBases);
    if (!pkgRoot) throw new Error('未找到 Word 文档解析组件 (mammoth)');
    try {
      const mammoth = requireHere(join(pkgRoot, 'lib', 'index.js')) as {
        extractRawText: (arg: { buffer: Buffer }) => Promise<{ value: string }>;
      };
      content = (await mammoth.extractRawText({ buffer: bytes })).value;
    } catch {
      throw new Error('无法读取 Word 文档，请检查文件是否损坏或加密');
    }
  } else {
    const pkgRoot = findPackageRoot('pdfjs-dist', searchBases);
    if (!pkgRoot) throw new Error('未找到 PDF 文档解析组件 (pdfjs-dist)');
    let loading: { promise: Promise<{ numPages: number; getPage: (n: number) => Promise<{ getTextContent: () => Promise<{ items: Array<{ str?: unknown; hasEOL?: boolean }> }> }> }>; destroy: () => Promise<void> } | undefined;
    try {
      const pdfMod = await import(pathToFileURL(join(pkgRoot, 'legacy', 'build', 'pdf.mjs')).href) as {
        getDocument: (opts: unknown) => typeof loading;
      };
      loading = pdfMod.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, useSystemFonts: true });
      if (!loading) throw new Error('PDF loader unavailable');
      const doc = await loading.promise;
      if (doc.numPages > 100) throw new Error('PDF 超过 100 页');
      const pages: string[] = [];
      let total = 0;
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i);
        const text = await page.getTextContent();
        const pageText = text.items
          .map(item => (typeof item.str === 'string' ? item.str : '') + (item.hasEOL ? '\n' : ' '))
          .join('')
          .trim();
        total += pageText.length;
        if (total > MAX_TEXT) throw new Error('需求文档超过 100000 字');
        pages.push(pageText);
      }
      content = pages.join('\n\n');
    } catch (error) {
      if (error instanceof Error && /超过 (?:100 页|100000 字)/.test(error.message)) throw error;
      throw new Error('无法读取 PDF，请检查文件是否损坏或加密');
    } finally {
      await loading?.destroy().catch(() => {});
    }
  }

  const trimmed = content.trim();
  if (!trimmed) throw new Error('需求文档内容为空');
  if (trimmed.length > MAX_TEXT) throw new Error('需求文档超过 100000 字');
  return { name: name.trim(), content: trimmed, characters: trimmed.length, kind: 'text' };
}
