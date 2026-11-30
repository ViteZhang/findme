-- FindMe 内置测评与通用量表引擎增量迁移（向后兼容 V0.5）
-- 可重复安全执行（idempotent）

alter table public.assessments
  add column if not exists source_mode text not null default 'upload',
  add column if not exists scale_id text,
  add column if not exists draft_answers jsonb not null default '{}'::jsonb,
  add column if not exists current_page integer not null default 0,
  add column if not exists started_at timestamptz;

alter table public.assessments
  drop constraint if exists assessments_source_mode_check;
alter table public.assessments
  add constraint assessments_source_mode_check check (source_mode in ('builtin', 'upload'));

-- 放宽 instrument 枚举限制，支持后续自研优化版量表名称
alter table public.assessments
  drop constraint if exists assessments_instrument_check;
alter table public.assessments
  add constraint assessments_instrument_check check (length(trim(instrument)) > 0);

-- 扩展 parse_status 支持站内作答中（in_progress）
alter table public.assessments
  drop constraint if exists assessments_parse_status_check;
alter table public.assessments
  add constraint assessments_parse_status_check
  check (parse_status in ('in_progress', 'uploading', 'parsing', 'completed', 'failed'));

create index if not exists idx_assessments_user_scale_status
  on public.assessments (user_id, scale_id, parse_status);
