import assert from 'node:assert/strict';
import { convertPinyin } from '../scripts/import-dictionary.mjs';

const cases = [
  ['zhuo1 zi5', 'zhuō zi', 'zhuozi'],
  ['xue2 xi2', 'xué xí', 'xuexi'],
  ['xu:3', 'xǚ', 'xv'],
  ['Zhong1 guo2', 'Zhōng guó', 'zhongguo'],
  ['peng2 you5', 'péng you', 'pengyou'],
  ['qian1ke4', 'qiān kè', 'qianke'],
  ['bai3wa3', 'bǎi wǎ', 'baiwa'],
  ['lu : 4', 'lǜ', 'lv'],
];

for (const [input, marked, normalized] of cases) {
  const actual = convertPinyin(input);
  assert.equal(actual.pinyin, marked, input);
  assert.equal(actual.pinyin_normalized, normalized, input);
  assert.equal(actual.pinyin_spaced.replace(/\s+/g, ''), normalized, input);
  console.log(`PASS ${input} -> ${marked}`);
}

console.log(`\n${cases.length}/${cases.length} importer conversion cases passed`);
