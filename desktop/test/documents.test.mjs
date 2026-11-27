import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseInputDocument } from '../core/documents.mjs';

const kernel = resolve(import.meta.dirname, '../../..', 'deepseek-harness');
const data = (name, bytes) => ({ name, base64: Buffer.from(bytes).toString('base64') });

function samplePdf() {
  const text = 'BT /F1 12 Tf 72 720 Td (Jws requirement sample) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n', offsets = [0];
  objects.forEach((value, index) => { offsets.push(Buffer.byteLength(out)); out += `${index + 1} 0 obj\n${value}\nendobj\n`; });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${offsets.length}\n0000000000 65535 f \n` + offsets.slice(1).map(value => String(value).padStart(10, '0') + ' 00000 n \n').join('');
  out += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'ascii');
}

test('读取 UTF-8 需求文档并拒绝无效格式、编码及空内容', async () => {
  assert.deepEqual(await parseInputDocument(data('需求.md', '第一条验收条件'), kernel), { name: '需求.md', content: '第一条验收条件' });
  await assert.rejects(parseInputDocument(data('需求.exe', 'text'), kernel), /请选择/);
  await assert.rejects(parseInputDocument(data('需求.txt', Buffer.from([0xff])), kernel), /UTF-8/);
  await assert.rejects(parseInputDocument(data('需求.txt', '  '), kernel), /没有可读取/);
  await assert.rejects(parseInputDocument(data('../需求.md', 'text'), kernel), /名称无效/);
});

const fixture = resolve(kernel, 'packages/bundle/web-app/tests/fixtures/document-conversion.docx');
test('读取 Word 需求文档的正文', { skip: !existsSync(fixture) }, async () => {
  const result = await parseInputDocument(data('需求.docx', readFileSync(fixture)), kernel);
  assert.ok(result.content.length > 0);
});

test('读取 PDF 需求文档中的文字', { skip: !existsSync(resolve(kernel, 'node_modules/.pnpm')) }, async () => {
  const result = await parseInputDocument(data('需求.pdf', samplePdf()), kernel);
  assert.match(result.content, /Jws requirement sample/);
});
