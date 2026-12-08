#!/usr/bin/env node
// KIROSHI — dictionary importer (Phase 2).
//
// Pulls CC-CEDICT + the HSK 2.0 six-level lists, normalises them and upserts
// public.dictionary_entries. Node builtins only (fetch, zlib, crypto, fs).
//
//   node scripts/import-dictionary.mjs --dry-run        # parse + report, no writes
//   SUPABASE_SERVICE_ROLE_KEY=… node scripts/import-dictionary.mjs
//   node scripts/import-dictionary.mjs --sql-out out.sql
//
// Env:
//   SUPABASE_URL                defaults to the kiroshi project URL
//   SUPABASE_SERVICE_ROLE_KEY   required for the REST upload path
//
// Sources (see DATA_LICENSES.md):
//   CC-CEDICT  CC BY-SA 4.0  https://www.mdbg.net/chinese/dictionary?page=cc-cedict
//   HSK 2.0    MIT           https://github.com/clem109/hsk-vocabulary
//
// Guarantees:
//   * deterministic ids — re-running updates unchanged rows instead of
//     duplicating them (legacy alias reconciliation is documented in
//     DATA_LICENSES.md when a future release moves w1..w24 targets)
//   * the 24 Phase 1 deck ids (w1..w24) are preserved via legacy_id
//   * the importer refuses to upload if CC-CEDICT's self-declared entry count
//     (#! entries=…) disagrees with the number of parsed entries.

import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { mkdirSync, writeFileSync, readFileSync, existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const SUPABASE_URL = process.env.SUPABASE_URL ?? 'https://pwezmenywetxfxzwhase.supabase.co';
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
const CEDICT_URL =
  'https://www.mdbg.net/chinese/export/cedict/cedict_1_0_ts_utf-8_mdbg.txt.gz';
const HSK_BASE =
  'https://api.github.com/repos/clem109/hsk-vocabulary/contents/hsk-vocab-json';
const HSK_LEVELS = 6;
// Downloads are cached outside the repo so a run never dirties the working
// tree. Override with KIROSHI_DICT_CACHE to reuse a warm cache elsewhere.
const CACHE_DIR =
  process.env.KIROSHI_DICT_CACHE ?? join(tmpdir(), 'kiroshi-dict-cache');

const args = new Set(process.argv.slice(2));
const DRY_RUN = args.has('--dry-run');
const SQL_OUT = nextArg('--sql-out');
const BATCH = 500;

function nextArg(flag) {
  const i = process.argv.indexOf(flag);
  return i > -1 ? process.argv[i + 1] : null;
}

// ---------------------------------------------------------------------------
// 1. Fetch sources
// ---------------------------------------------------------------------------

async function get(url, init) {
  // A stalled source must fail cleanly instead of producing Node's opaque
  // "terminated" error. The integrity gate below still protects partial data.
  const signal = AbortSignal.timeout(120000);
  let res;
  try {
    res = await fetch(url, { ...init, signal });
  } catch (err) {
    throw new Error(`GET ${url} failed: ${err.cause?.message || err.message}`);
  }
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  return res;
}

function writeCache(path, content) {
  // Never expose a partial download as a valid warm cache after interruption.
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, content);
  renameSync(temp, path);
}

async function fetchCedict() {
  const cachePath = join(CACHE_DIR, 'cedict.txt.gz');
  if (existsSync(cachePath)) return gunzipSync(readFileSync(cachePath)).toString('utf8');
  const res = await get(CEDICT_URL);
  const buf = Buffer.from(await res.arrayBuffer());
  writeCache(cachePath, buf);
  return gunzipSync(buf).toString('utf8');
}

// The repo serves raw JSON from raw.githubusercontent.com, but that host was
// resetting connections from this network. The contents API returns the same
// bytes base64-encoded, so use it and fall back to raw.
async function fetchHskLevel(level) {
  const name = `hsk-level-${level}.json`;
  const cachePath = join(CACHE_DIR, name);
  if (existsSync(cachePath)) return JSON.parse(readFileSync(cachePath, 'utf8'));

  let list = null;
  try {
    const res = await get(`${HSK_BASE}/${name}`, {
      headers: { Accept: 'application/vnd.github+json' },
    });
    const doc = await res.json();
    if (doc?.encoding === 'base64' && doc.content) {
      list = JSON.parse(Buffer.from(doc.content, 'base64').toString('utf8'));
    }
  } catch {
    /* fall through to raw */
  }
  if (!list) {
    const res = await get(
      `https://raw.githubusercontent.com/clem109/hsk-vocabulary/master/hsk-vocab-json/${name}`,
    );
    list = await res.json();
  }
  writeCache(cachePath, JSON.stringify(list));
  return list;
}

// ---------------------------------------------------------------------------
// 2. Pinyin: numbered ASCII -> tone marks, and toneless normalisation
// ---------------------------------------------------------------------------

const VOWEL_MARKS = {
  a: ['ā', 'á', 'ǎ', 'à'],
  e: ['ē', 'é', 'ě', 'è'],
  i: ['ī', 'í', 'ǐ', 'ì'],
  o: ['ō', 'ó', 'ǒ', 'ò'],
  u: ['ū', 'ú', 'ǔ', 'ù'],
  ü: ['ǖ', 'ǘ', 'ǚ', 'ǜ'],
};

// Which vowel carries the tone mark (standard rules):
//   a/e win outright; "ou" marks o; otherwise the last vowel.
function markIndex(syllable) {
  const lower = syllable.toLowerCase();
  const a = lower.indexOf('a');
  if (a > -1) return a;
  const e = lower.indexOf('e');
  if (e > -1) return e;
  const ou = lower.indexOf('ou');
  if (ou > -1) return ou;
  let last = -1;
  for (let i = 0; i < lower.length; i++) {
    if ('iouü'.includes(lower[i])) last = i;
  }
  return last;
}

// CEDICT sometimes spaces the umbrella: "lu : 4". Collapse it before parsing.
function cleanSyllable(raw) {
  return raw.replace(/\s*:\s*/g, ':').trim();
}

/** "zhuo1" -> { marked: "zhuō", plain: "zhuo" } */
function toneSyllable(raw) {
  const s = cleanSyllable(raw);
  const m = /^([A-Za-zü:]+)([1-5])?$/.exec(s);
  if (!m) return { marked: s, plain: s.toLowerCase().replace(/u:/g, 'v') };

  const letters = m[1];
  const tone = m[2] ? Number(m[2]) : 5;
  // u: is the CEDICT spelling of ü.
  const base = letters.replace(/u:/g, 'ü');
  const plainBase = base.replace(/ü/g, 'v');

  if (tone === 5 || !m[2]) return { marked: base, plain: plainBase };

  const idx = markIndex(base);
  if (idx < 0) return { marked: base, plain: plainBase };
  const vowel = base[idx].toLowerCase();
  const marks = VOWEL_MARKS[vowel];
  if (!marks) return { marked: base, plain: plainBase };
  const markedChar = marks[tone - 1];
  // Preserve a capital initial (CEDICT writes "Zhong1" for 中国).
  const outChar =
    base[idx] === base[idx].toUpperCase() ? markedChar.toUpperCase() : markedChar;
  return {
    marked: base.slice(0, idx) + outChar + base.slice(idx + 1),
    plain: plainBase,
  };
}

/** "Zhong1 guo2" / "xiao4 lu:4" -> { pinyin, spaced, normalized } */
export function convertPinyin(raw) {
  // CEDICT occasionally emits "lu : 4" (spaces around the ü colon). Collapse
  // before splitting on whitespace, or the ":" and tone digit become tokens.
  const cleaned = raw.replace(/([A-Za-zü])\s*:\s*(\d)/g, '$1:$2')
    // A small legacy CEDICT subset writes qian1ke4 as one token. Split between
    // a tone digit and the next letter before normalising syllables.
    .replace(/([A-Za-zü:]+[1-5])(?=[A-Za-zü])/g, '$1 ');
  const syllables = cleaned
    .split(/\s+/)
    .map(cleanSyllable)
    .filter(Boolean)
    .map(toneSyllable);
  const pinyin = syllables.map((s) => s.marked).join(' ');
  // The search forms are always lowercase so they compare directly against the
  // client's normalizePinyin() output.
  const spaced = syllables.map((s) => s.plain.toLowerCase()).join(' ');
  return {
    pinyin,
    pinyin_spaced: spaced,
    pinyin_normalized: spaced.replace(/\s+/g, ''),
  };
}

// ---------------------------------------------------------------------------
// 3. Parse CC-CEDICT
// ---------------------------------------------------------------------------

const CEDICT_RE = /^(\S+)\s+(\S+)\s+\[([^\]]*)\]\s+\/(.*)\/$/;

function parseCedict(text) {
  const lines = text.split(/\r?\n/);
  const meta = { entries: null, date: null, license: null };
  const rows = [];
  const seen = new Set();
  const usedIds = new Set();
  let skipped = 0;

  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith('#')) {
      const m = /^#!\s*(\w+)=(.*)$/.exec(line);
      if (m) meta[m[1]] = m[2].trim();
      continue;
    }
    const m = CEDICT_RE.exec(line);
    if (!m) {
      skipped++;
      continue;
    }
    const [, traditional, simplified, rawPinyin, glossBlob] = m;
    const allGlosses = glossBlob
      .split('/')
      .map((g) => g.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    // "CL:個|个[ge4]" is classifier metadata, not a definition. Drop it when
    // real glosses remain so cards and search stay readable.
    const withoutClassifiers = allGlosses.filter((g) => !/^CL:/i.test(g));
    const meanings = withoutClassifiers.length ? withoutClassifiers : allGlosses;
    if (!meanings.length) {
      skipped++;
      continue;
    }

    const numbered = rawPinyin.replace(/\s*:\s*/g, ':').toLowerCase();
    // Whitespace is formatting, not identity. Canonicalising it keeps saved ids
    // stable if upstream respaces a reading without changing its pronunciation.
    const canonicalNumbered = numbered.replace(/\s+/g, ' ').trim();
    // CC-CEDICT legitimately repeats a headword with different sense sets
    // (e.g. 丁 appears twice). Keep every entry 1:1 with the file and fold an
    // occurrence index into the id key so the ids stay stable and unique.
    const baseKey = `${traditional}\u001f${simplified}\u001f${canonicalNumbered}`;
    let occurrence = 0;
    let key = baseKey;
    while (seen.has(key)) key = `${baseKey}\u001f${++occurrence}`;
    seen.add(key);

    let id = 'c' + createHash('sha1').update(key).digest('hex').slice(0, 16);
    if (usedIds.has(id)) {
      // Vanishingly unlikely; widen deterministically instead of colliding.
      id = 'c' + createHash('sha1').update(key).digest('hex').slice(0, 32);
    }
    usedIds.add(id);

    const py = convertPinyin(rawPinyin);
    rows.push({
      id,
      legacy_id: null,
      simplified,
      traditional,
      ...py,
      meanings,
      meaning_search: '|' + meanings.map((g) => g.toLowerCase()).join('|') + '|',
      hsk: null,
      source_release: '',
    });
  }

  return { rows, meta, skipped };
}

// ---------------------------------------------------------------------------
// 4. HSK 2.0 overlay
// ---------------------------------------------------------------------------

async function loadHsk() {
  const byHanzi = new Map();
  const perLevel = {};
  for (let level = 1; level <= HSK_LEVELS; level++) {
    const list = await fetchHskLevel(level);
    perLevel[level] = list.length;
    for (const entry of list) {
      const hanzi = String(entry.hanzi ?? '').trim();
      if (!hanzi) continue;
      const prev = byHanzi.get(hanzi);
      // Lowest level wins when a word appears in more than one band.
      if (!prev || level < prev.hsk) {
        byHanzi.set(hanzi, { hsk: level, pinyin: entry.pinyin ?? '' });
      }
    }
  }
  return { byHanzi, perLevel };
}

// ---------------------------------------------------------------------------
// 5. Phase 1 legacy deck (w1..w24) — ids must keep resolving
// ---------------------------------------------------------------------------

const LEGACY = {
  w1: '学习', w2: '朋友', w3: '喜欢', w4: '中国', w5: '明白', w6: '准备',
  w7: '问题', w8: '休息', w9: '决定', w10: '环境', w11: '认真', w12: '习惯',
  w13: '坚持', w14: '经验', w15: '效率', w16: '负责', w17: '趋势', w18: '结构',
  w19: '突破', w20: '逻辑', w21: '凝视', w22: '精密', w23: '轮廓', w24: '秩序',
};

// Phase 1 pinyin, used to disambiguate homographs (e.g. 突破 vs 突破).
const LEGACY_PINYIN = {
  w1: 'xuexi', w2: 'pengyou', w3: 'xihuan', w4: 'zhongguo', w5: 'mingbai',
  w6: 'zhunbei', w7: 'wenti', w8: 'xiuxi', w9: 'jueding', w10: 'huanjing',
  w11: 'renzhen', w12: 'xiguan', w13: 'jianchi', w14: 'jingyan', w15: 'xiaolv',
  w16: 'fuze', w17: 'qushi', w18: 'jiegou', w19: 'tupo', w20: 'luoji',
  w21: 'ningshi', w22: 'jingmi', w23: 'lunkuo', w24: 'zhixu',
};

function applyLegacy(rows) {
  const bySimplified = new Map();
  for (const row of rows) {
    const list = bySimplified.get(row.simplified);
    if (list) list.push(row);
    else bySimplified.set(row.simplified, [row]);
  }
  return { bySimplified, ...assignLegacy(bySimplified) };
}

function assignLegacy(bySimplified) {
  const assigned = [];
  const missing = [];
  for (const [legacyId, hanzi] of Object.entries(LEGACY)) {
    const candidates = bySimplified.get(hanzi) ?? [];
    if (!candidates.length) {
      missing.push({ legacyId, hanzi, reason: 'not in CC-CEDICT' });
      continue;
    }
    const want = LEGACY_PINYIN[legacyId];
    const match =
      candidates.find((r) => r.pinyin_normalized === want) ?? candidates[0];
    match.legacy_id = legacyId;
    assigned.push({ legacyId, hanzi, id: match.id, pinyin: match.pinyin });
  }
  return { assigned, missing };
}

// ---------------------------------------------------------------------------
// 6. Upload (service-role REST upsert) / SQL dump
// ---------------------------------------------------------------------------

const COLUMNS = [
  'id', 'legacy_id', 'simplified', 'traditional', 'pinyin',
  'pinyin_normalized', 'pinyin_spaced', 'meanings', 'meaning_search',
  'hsk', 'source_release', 'updated_at',
];

async function upload(rows) {
  if (!SERVICE_KEY) {
    throw new Error(
      'SUPABASE_SERVICE_ROLE_KEY is not set — cannot upload (use --dry-run or --sql-out).',
    );
  }
  const endpoint =
    `${SUPABASE_URL}/rest/v1/dictionary_entries?on_conflict=id`;
  const headers = {
    apikey: SERVICE_KEY,
    Authorization: `Bearer ${SERVICE_KEY}`,
    'Content-Type': 'application/json',
    Prefer: 'resolution=merge-duplicates,return=minimal',
  };

  let sent = 0;
  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH);
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(batch),
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 600);
      throw new Error(`upsert batch @${i} -> HTTP ${res.status}: ${detail}`);
    }
    sent += batch.length;
    process.stdout.write(`\r  uploaded ${sent}/${rows.length}`);
  }
  process.stdout.write('\n');
  return sent;
}

function sqlLiteral(value) {
  if (value === null || value === undefined) return 'NULL';
  if (Array.isArray(value)) {
    if (!value.length) return `'{}'::text[]`;
    const items = value.map((v) => `'${String(v).replace(/'/g, "''")}'`);
    return `ARRAY[${items.join(',')}]::text[]`;
  }
  if (typeof value === 'number') return String(value);
  return `'${String(value).replace(/'/g, "''")}'`;
}

function writeSql(rows, path) {
  const cols = COLUMNS.join(', ');
  const chunks = [];
  chunks.push('begin;');
  for (let i = 0; i < rows.length; i += BATCH) {
    const values = rows.slice(i, i + BATCH).map((row) => {
      const vals = COLUMNS.map((c) => sqlLiteral(row[c]));
      return `(${vals.join(', ')})`;
    });
    chunks.push(
      `insert into public.dictionary_entries (${cols}) values\n${values.join(',\n')}\n` +
        `on conflict (id) do update set\n` +
        COLUMNS.filter((c) => c !== 'id')
          .map((c) => `  ${c} = excluded.${c}`)
          .join(',\n') +
        ';',
    );
  }
  chunks.push('commit;');
  writeFileSync(path, chunks.join('\n\n') + '\n');
  return path;
}

// ---------------------------------------------------------------------------
// 7. Main
// ---------------------------------------------------------------------------

async function main() {
  console.log('KIROSHI dictionary import');
  mkdirSync(CACHE_DIR, { recursive: true });

  const [cedictText, hsk] = await Promise.all([fetchCedict(), loadHsk()]);
  const { rows, meta, skipped } = parseCedict(cedictText);

  console.log(`\nCC-CEDICT  release=${meta.date ?? '?'}  declared=${meta.entries ?? '?'}  parsed=${rows.length}  skipped=${skipped}`);
  console.log(
    `HSK 2.0     ` +
      Object.entries(hsk.perLevel)
        .map(([lvl, n]) => `L${lvl}=${n}`)
        .join(' ') +
      `  unique=${hsk.byHanzi.size}`,
  );

  // Integrity gate: the file's own header must agree with what we parsed.
  if (meta.entries && Number(meta.entries) !== rows.length) {
    throw new Error(
      `CC-CEDICT entry count mismatch: header says ${meta.entries}, parsed ${rows.length}`,
    );
  }

  let hskTagged = 0;
  for (const row of rows) {
    const hit = hsk.byHanzi.get(row.simplified);
    if (hit) {
      row.hsk = hit.hsk;
      hskTagged++;
    }
  }

  const legacy = applyLegacy(rows);
  const release = `cc-cedict@${meta.date ?? 'unknown'};hsk2.0-clem109`;
  for (const row of rows) row.source_release = release;

  const byHanziIndex = new Set(rows.map((r) => r.simplified));
  const hskWithoutCedict = [...hsk.byHanzi.keys()].filter(
    (hanzi) => !byHanziIndex.has(hanzi),
  );

  console.log(
    `\nOverlay     hsk-tagged=${hskTagged}  legacy=${legacy.assigned.length}/24` +
      `  hsk-not-in-cedict=${hskWithoutCedict.length}`,
  );
  if (legacy.missing.length) {
    console.log(`  MISSING legacy ids: ${JSON.stringify(legacy.missing)}`);
    process.exitCode = 1;
  }

  const importStartedAt = new Date().toISOString();
  for (const row of rows) row.updated_at = importStartedAt;

  const ids = new Set(rows.map((r) => r.id));
  if (ids.size !== rows.length) throw new Error('deterministic id collision');
  const legacyIds = rows.filter((r) => r.legacy_id);
  if (legacyIds.length !== legacy.assigned.length) {
    throw new Error('legacy_id assignment mismatch');
  }

  if (DRY_RUN) {
    console.log('\n--dry-run: no writes.');
    console.log('sample:', JSON.stringify(rows[0], null, 1).slice(0, 600));
    return;
  }

  if (SQL_OUT) {
    const out = writeSql(rows, SQL_OUT);
    console.log(`\nSQL written to ${out}`);
    return;
  }

  console.log(`\nUploading ${rows.length} rows in batches of ${BATCH}…`);
  const sent = await upload(rows);
  console.log(`Done. ${sent} rows upserted.`);
}

// Only run when executed directly, so tests can import convertPinyin without
// triggering a download/upload side effect.
const entry = process.argv[1] ? fileURLToPath(import.meta.url) === process.argv[1] : false;
if (entry) {
  main().catch((err) => {
    console.error('\nIMPORT FAILED:', err.message);
    process.exit(1);
  });
}