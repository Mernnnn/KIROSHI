-- Allow cached essay generation. Grading is never cached.
alter table public.ai_cache drop constraint ai_cache_task_check;
alter table public.ai_cache add constraint ai_cache_task_check
  check (task in ('sentence', 'cloze', 'passage', 'essay_generate'));

comment on column public.ai_cache.task is
  'sentence | cloze | passage | essay_generate. Essay grading is never cached.';
comment on column public.ai_cache.word_key is
  'Word tasks use a context digest; default passages use topic:<topic>, personalized passages use p:<digest>, and essays use g:<digest>. Maximum 240 characters.';
