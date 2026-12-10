# Phase 3 — unverified review shortlist

These are real YouTube metadata results returned by official APIs on 2026-12-09.
They are **private, unverified candidates**, not lessons, recommendations, or
claims of enjoyment. None has an imported transcript, reviewed HSK level, or
public visibility. Watch the actual video before selecting it.

Start with the first six for content diversity. The alternates are shorter.

| Review | Type | Candidate | Channel | Length | What to check first |
|---|---|---|---|---|---|
| 1 | Everyday life | [中国高中生VLOG：我在高中上学的一周](https://www.youtube.com/watch?v=4dnbJo8Icjs) | 阿家家家家家Lily | 8:45 | Clear daily-life speech, age-appropriate classroom vocabulary |
| 2 | Food | [广东台山黄鳝饭，特色金沙鸡，汶村五味鹅](https://www.youtube.com/watch?v=2QwAEIEF8eA) | 阿星探店Chinese Food Tour | 15:42 | Natural restaurant/food dialogue and regional accent |
| 3 | Animat ion | [《中国奇谭》第1话：小妖怪的夏天](https://www.youtube.com/watch?v=2iefR6VbE8E) | 哔哩哔哩动画 Anime Made By Bilibili | 22:33 | Dialogue density, fantasy vocabulary, official-channel provenance |
| 4 | Drama | [《非凡医者》EP1](https://www.youtube.com/watch?v=2SAbRzIxrr0) | MangoTV Monsoon | 48:30 | Medical vocabulary may be advanced; check opening 10 minutes first |
| 5 | Interview | [对话蔡康永：如何做一个温柔且清醒的人](https://www.youtube.com/watch?v=K2vBHUUqWoI) | 一刻Talks | 12:35 | Conversational turn-taking, abstract vocabulary, subtitle accuracy |
| 6 | Review | [《大濛》1950年代的台北風景](https://www.youtube.com/watch?v=23z_58tTaZY) | 半瓶醋 | 8:30 | Traditional Chinese, historical/cultural vocabulary, spoiler tolerance |
| Alt | Drama | [《暗里着迷》第1集](https://www.youtube.com/watch?v=DrJ718VKRtk) | MangoTV Short Play | 16:38 | Faster romantic dialogue; official channel |
| Alt | Animation | [《武动乾坤》EP01](https://www.youtube.com/watch?v=t5ynSZq0yUI) | 阅文动画官方频道 | 24:04 | Specialized fantasy terms; likely not beginner material |
| Alt | Everyday life | [台北內湖咖啡、早午餐、書店與手作披薩](https://www.youtube.com/watch?v=3APZp7PPMLE) | from apartment | 12:23 | Speech-to-music ratio and Traditional Chinese |
| Alt | Variety | [《先出发再说》EP01](https://www.youtube.com/watch?v=_UUeNjZp9as) | MangoTV Lifestyle | 92:48 | Long review burden, overlapping speech, travel vocabulary |

## What to pay attention to

1. **Chinese first:** Is there enough actual Mandarin dialogue, rather than music,
   English narration, or long silent scenes? Is the audio clear?
2. **Would a learner choose this?** Judge engagement only after watching. Search
   ranking and titles do not establish enjoyment.
3. **Level:** Assign exactly one legacy HSK 2.0 level 1–6 after reviewing the
   transcript. Do not infer it from the title, query, or channel.
4. **Transcript rights:** Obtain a manually supplied authorized transcript or a
   channel-owner/authorized-editor export. Caption availability is not permission
   or access. Do not use timedtext, Innertube, scraping, or fabricated captions.
5. **Transcript quality:** Check every Chinese line, pinyin, English translation,
   and timestamp against the actual playback. Prefer a short, fully checked clip
   over publishing a long, weakly checked episode.
6. **Suitability:** Check accent/speed, overlapping speakers, sensitive topics,
   and regional Traditional/Simplified usage.
7. **Playback:** After publication, test the embedded player and external YouTube
   fallback over HTTP. Public/embeddable metadata cannot guarantee every region
   or rights holder will allow playback.

## Selected for review

Three candidates were selected 2026-12-10, in priority order. Levels are
provisional until confirmed against the transcript during review. Payload
templates live in `review/` (git-ignored); fill in the transcript, source and
reviewer there.

| Priority | Candidate | YouTube ID | Provisional level |
|---|---|---|---|
| 1 | 《中国奇谭》第1话：小妖怪的夏天 | `2iefR6VbE8E` | HSK 4–5 |
| 2 | 中国高中生VLOG：我在高中上学的一周 | `4dnbJo8Icjs` | HSK 3–4 |
| 3 | 《非凡医者》EP1 | `2SAbRzIxrr0` | HSK 5–6 |

## Discovery limitations seen in the real run

The bounded run inserted 36 private candidates, refreshed 14 existing rows,
skipped 7, and rejected/published none. Existing private rows were retained.
Metadata diversity is good, but it is not a quality verdict.

One language-learning item, `fRgFbmu6teQ` (“Introduce My Daily Routine in
Chinese”), passed the title/channel filter. This confirms the filter reduces
lesson-dominated results but cannot eliminate every lesson. Human review remains
necessary. No candidate has been presented as verified or published.
