#!/usr/bin/env node
/**
 * 冷开脚本预算校验：
 *  - 解析 public/index.html 中冷开直接 <script src> 的脚本字节总和，必须 < 129000 B；
 *  - 阶梯费率演算包 fare-calc.js 不得出现在冷开静态脚本中，且 shell.js 只能动态 import 它。
 */
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'public', 'index.html'), 'utf8');
const MAX_COLD_BYTES = 129000;

const scriptSrcs = [...html.matchAll(/<script[^>]+src=["']([^"']+)["']/g)].map((m) => m[1]);
let total = 0;
const rows = [];
for (const src of scriptSrcs) {
  const rel = src.replace(/^\//, '');
  const file = join(root, 'public', rel.split('?')[0]);
  const bytes = statSync(file).size;
  total += bytes;
  rows.push({ src, bytes });
}

const shell = readFileSync(join(root, 'public', 'assets', 'shell.js'), 'utf8');
const fareChunk = statSync(join(root, 'public', 'assets', 'fare-calc.js')).size;
const staticallyReferencedFare = scriptSrcs.some((s) => /fare-calc/.test(s));
const dynamicImportFare = /import\(['"]\/assets\/fare-calc\.js/.test(shell);

console.log('冷开直接加载脚本：');
for (const r of rows) console.log(`  ${r.src}  ${r.bytes.toLocaleString('en-US')} B`);
console.log(`  合计 ${total.toLocaleString('en-US')} B（阈值 ${MAX_COLD_BYTES.toLocaleString('en-US')} B）`);
console.log(`懒加载演算包 fare-calc.js：${fareChunk.toLocaleString('en-US')} B；冷开静态引用=${staticallyReferencedFare}；shell 动态 import=${dynamicImportFare}`);

let fail = false;
if (total >= MAX_COLD_BYTES) { console.error(`FAIL: 冷开脚本 ${total} B >= ${MAX_COLD_BYTES} B`); fail = true; }
if (staticallyReferencedFare) { console.error('FAIL: fare-calc.js 被冷开静态加载，违反点开试算才加载'); fail = true; }
if (!dynamicImportFare) { console.error('FAIL: shell.js 未动态 import fare-calc.js'); fail = true; }
if (fail) process.exit(1);
console.log('BUDGET OK');
