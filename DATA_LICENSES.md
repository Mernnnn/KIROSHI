# Data Licenses & Attribution

KIROSHI ships third-party reference data in `public.dictionary_entries`. This
file records provenance, license terms and the attribution each license
requires. It is the canonical source for the notices shown in the app.

The dictionary is **reference data only**. It is read-only for every client;
writes come exclusively from `scripts/import-dictionary.mjs` under the service
role. See `supabase/migrations/0005_dictionary.sql`.

---

## 1. CC-CEDICT — Chinese–English dictionary

| | |
|---|---|
| **Used for** | `simplified`, `traditional`, `pinyin`, `meanings` on every row |
| **Rows** | 125,557 entries (header `#! entries=125557`) |
| **Release in use** | `2026-12-07T06:04:36Z` (`#! date` in the file header) |
| **Source** | <https://www.mdbg.net/chinese/export/cedict/cedict_1_0_ts_utf-8_mdbg.txt.gz> |
| **Project home** | <https://www.mdbg.net/chinese/dictionary?page=cc-cedict> · <https://cc-cedict.org/wiki/> |
| **License** | Creative Commons Attribution-ShareAlike 4.0 International (**CC BY-SA 4.0**) |
| **License URL** | <https://creativecommons.org/licenses/by-sa/4.0/> |

CC-CEDICT is a community-maintained dictionary published by MDBG, derived from
the original CEDICT by Paul Andrew Denisowski (© 1997, 1998).

### Required attribution

> Chinese–English dictionary data from **CC-CEDICT**, published by MDBG,
> licensed under **CC BY-SA 4.0**.
> <https://www.mdbg.net/chinese/dictionary?page=cc-cedict>

The app must display this attribution wherever dictionary content is shown. It
is rendered in the dictionary view, reader and video views, and global footer,
together with the license link, modification notice, and HSK/MIT attribution.

### ShareAlike obligations (important)

CC BY-SA 4.0 is a copyleft license. Because KIROSHI distributes a **derivative
database** of CC-CEDICT (normalised pinyin, split glosses, HSK overlay), the
following applies:

1. **Attribution** — credit CC-CEDICT, link to the license, and indicate that
   the data was modified (pinyin converted to tone marks; glosses split into an
   array; HSK levels overlaid).
2. **ShareAlike** — if the derived dictionary data is distributed, it must be
   released under CC BY-SA 4.0 or a compatible license. This covers the
   *dictionary data*, **not** KIROSHI's application source code, which is a
   separate work (a "collection" under CC BY-SA §2(a)(5)).
3. **No additional restrictions** — the data may not be redistributed under
   terms that forbid what CC BY-SA permits.

**Operational consequence:** if the dictionary table is ever exported, dumped to
a public bucket, or shipped inside a downloadable dataset, that export must
carry this attribution and the CC BY-SA 4.0 notice. Serving rows through the
app's read-only RPCs is normal use, provided the in-app attribution stays
visible.

---

## 2. HSK 2.0 vocabulary (six levels) — `clem109/hsk-vocabulary`

| | |
|---|---|
| **Used for** | the `hsk` column (level 1–6 overlay) |
| **Rows** | 5,000 word entries → 4,993 unique headwords |
| **Coverage** | 4,990 of 4,993 headwords matched a CC-CEDICT row (99.94%); 5,601 sense rows tagged |
| **Source** | <https://github.com/clem109/hsk-vocabulary> |
| **Files** | `hsk-vocab-json/hsk-level-{1..6}.json` |
| **License** | MIT License |
| **Copyright** | © 2018 Clement Venard |
| **License URL** | <https://github.com/clem109/hsk-vocabulary/blob/master/LICENSE> |

The list follows the official HSK 2.0 six-band vocabulary (levels 1–6). The
overlay is intentionally **headword-level**: every CC-CEDICT sense row sharing
an HSK headword receives that level, even when the HSK list uses only one sense.
This explains why 5,601 rows are tagged for 4,990 matched headwords.

### Required attribution

> HSK vocabulary levels from **clem109/hsk-vocabulary** (© 2018 Clement
> Venard), licensed under the **MIT License**.

The full MIT permission notice is reproduced below as the license requires:

```
MIT License

Copyright (c) 2018 Clement Venard

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Known gaps

Three HSK headwords are compound phrases that CC-CEDICT stores only as
components, so they have no direct dictionary row:

| Headword | HSK level | Note |
|---|---|---|
| 打篮球 | 2 | CEDICT has 打 + 篮球 separately |
| 系领带 | 5 | CEDICT has 系 + 领带 separately |
| 纽扣儿 | 6 | CEDICT has 纽扣 (without the 儿 suffix) |

They are absent from `dictionary_entries` by design; the importer reports them
as `hsk-not-in-cedict=3` on every run rather than inventing an entry. No HSK
row is dropped silently.

---

## 3. Derived values computed by KIROSHI

These columns are KIROSHI's own transformations of the CC-CEDICT fields and are
governed by the CC BY-SA 4.0 ShareAlike terms described above:

| Column | Derivation |
|---|---|
| `id` | `"c" + sha1(traditional ␟ simplified ␟ canonical numbered pinyin [␟ occurrence])[0:16]` — occurrence starts at 1 and is appended only for repeated identical headword/pronunciation keys; a 32-hex digest is used only on a 16-hex collision |
| `legacy_id` | Phase 1 deck ids `w1`…`w24`, mapped to their CC-CEDICT rows so existing `saved_words.word_id` values keep resolving |
| `pinyin` | number→tone-mark conversion of CEDICT's numbered ASCII (`zhuo1` → `zhuō`), `u:` → `ü` |
| `pinyin_spaced` | same conversion, tone marks removed, `ü` → `v`, syllables space-separated |
| `pinyin_normalized` | `pinyin_spaced` with spaces removed (matches the client's `normalizePinyin()`) |
| `meaning_search` | lowercased glosses joined with `\|` delimiters, trigram-indexed |
| `source_release` | provenance tag, e.g. `cc-cedict@2026-12-07T06:04:36Z;hsk2.0-clem109` |

IDs are stable when upstream headwords/readings are unchanged: whitespace around
pinyin syllables is canonicalised before hashing. Exact duplicate senses retain
upstream occurrence order; if upstream reorders those otherwise-identical rows,
their generated IDs can exchange meanings. This preserves all entries but is a
known limitation of source data without stable per-sense identifiers.

## 4. Re-importing

```bash
# parse + validate only, no writes
node scripts/import-dictionary.mjs --dry-run

# write to Supabase (service role key never committed)
SUPABASE_SERVICE_ROLE_KEY=… node scripts/import-dictionary.mjs

# emit a reviewable SQL dump instead
node scripts/import-dictionary.mjs --sql-out dict.sql
```

The importer refuses to upload when CC-CEDICT's self-declared `#! entries`
count disagrees with the number of parsed lines, so a truncated download can
never silently shrink the table.

When the upstream release changes, update the `source_release` value and the
"Release in use" line in this file. If the deterministic target of any `w1`–`w24`
legacy mapping changes, reconcile those aliases in one service-role SQL
transaction before running the REST upsert; otherwise the old row's unique
`legacy_id` can collide with the new target. The importer currently performs
upserts only: it does not delete upstream-removed entries or reconcile legacy
aliases automatically.

---

## 5. YouTube video metadata and transcripts

Video titles, channel names, thumbnails, duration and availability come from the
**YouTube Data API v3**. They remain subject to the
[YouTube API Services Terms of Service](https://developers.google.com/youtube/terms/api-services-terms-of-service)
and [Developer Policies](https://developers.google.com/youtube/terms/developer-policies).
The catalog stores the YouTube ID and channel/provenance fields, refreshes
metadata within 30 calendar days, and hides stale records until refreshed.
Playback uses the official embedded player or an external YouTube link; KIROSHI
does not host the videos.

The API's caption-availability flag does **not** grant access to caption text.
`captions.download` is restricted to a video owner or authorized caption editor
using OAuth. Undocumented `timedtext`, Innertube, and scraping endpoints are not
used. A transcript can be published only from an authorized manual/channel-owner
source, with its source and reviewer recorded in the catalog. HSK assignment,
Chinese text, pinyin, English, and timestamps require human review.

Discovery candidates enter `review` with no guessed HSK level and are invisible to learners. Reviewer
approval does not assert ownership of third-party video or transcript content;
operators must confirm they have permission to store and display imported
transcripts. See `PHASE3.md` for the acceptance gates and operational workflow.
