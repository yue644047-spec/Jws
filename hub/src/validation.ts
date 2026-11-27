import type { Kind, NewItem } from './store.ts';
export class InputError extends Error {}
const kinds: Kind[] = ['text', 'url', 'image', 'notification', 'clipboard', 'voice'];
export function validateItem(value: unknown): NewItem {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InputError('内容必须是 JSON 对象');
  const row = value as Record<string, unknown>;
  const string = (key: string, max: number, fallback = ''): string => {
    const v = row[key];
    if (v === undefined) return fallback;
    if (typeof v !== 'string' || v.length > max || v.includes('\0')) throw new InputError(key + ' 格式或长度不正确');
    return v;
  };
  const kind = string('kind', 30, 'text') as Kind;
  if (!kinds.includes(kind)) throw new InputError('不支持的 kind');
  const text = string('text', 200_000), source = string('source', 100, 'mobile');
  const app = string('app', 256), device = string('device', 128), clientId = string('clientId', 128);
  const title = string('title', 500), url = string('url', 4096);
  if (url && !/^https?:\/\//i.test(url)) throw new InputError('url 必须使用 HTTP 或 HTTPS');
  if (clientId && (!device || !/^[a-zA-Z0-9._:-]+$/.test(clientId))) throw new InputError('clientId 需要 device，且只能包含字母、数字、._:-');
  if (row.createdAt !== undefined && (typeof row.createdAt !== 'number' || !Number.isSafeInteger(row.createdAt) ||
      row.createdAt < 0 || row.createdAt > 8_640_000_000_000_000)) throw new InputError('createdAt 必须是有效的毫秒时间戳');
  let image = string('image', 12_000_000).replace(/^data:image\/(png|jpeg);base64,/, '');
  if (image) {
    if (image.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(image)) throw new InputError('image 必须是 base64');
    const bytes = Buffer.from(image, 'base64');
    if (bytes.toString('base64') !== image) throw new InputError('image 必须使用完整的 base64 编码');
    const isPng = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const isJpg = bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    if (bytes.length > 8 * 1024 * 1024 || (!isPng && !isJpg)) throw new InputError('仅支持不超过 8 MiB 的 PNG 或 JPEG');
    image = bytes.toString('base64');
  }
  if (kind === 'image' && !image) throw new InputError('image 类型需要图片');
  if (!text.trim() && !url && !image) throw new InputError('内容不能为空');
  return { kind, source, text, app: app || undefined, device: device || undefined,
    clientId: clientId || undefined, title: title || undefined, url: url || undefined,
    image: image || undefined, createdAt: row.createdAt as number | undefined };
}
