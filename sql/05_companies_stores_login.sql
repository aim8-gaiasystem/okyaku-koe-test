-- 会社・店舗・ログインに対応するための表（SupabaseのSQL Editorで1回だけ実行）
-- 実行すると、今までのデータはすべて「株式会社サンプルマート（仮）みどり台店（仮）」のデータになります

-- ① 会社
create table if not exists companies (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz default now(),
  name text not null
);

-- ② 店舗。店員さん用とお客様用の専用リンクの「鍵」を、店ごとに持つ
create table if not exists stores (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz default now(),
  company_id uuid not null references companies(id) on delete cascade,
  name text not null,
  staff_token text not null unique default replace(gen_random_uuid()::text, '-', ''),
  customer_token text not null unique default replace(gen_random_uuid()::text, '-', '')
);

-- ③ ログインできる人。hq（本社：全店を見られる）／manager（店長：自分の店だけ）
create table if not exists members (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz default now(),
  company_id uuid not null references companies(id) on delete cascade,
  role text not null check (role in ('hq', 'manager')),
  store_id uuid references stores(id) on delete set null,
  email text
);

-- 画面から直接は読み書きできないようにする（Vercelの裏側からだけ操作する）
alter table companies enable row level security;
alter table stores enable row level security;
alter table members enable row level security;

-- ④ 声・レポート・提案に、会社と店舗の列を足す（レポートの store_id が空＝全店のレポート）
alter table voices add column if not exists company_id uuid references companies(id) on delete cascade;
alter table voices add column if not exists store_id uuid references stores(id) on delete set null;
alter table reports add column if not exists company_id uuid references companies(id) on delete cascade;
alter table reports add column if not exists store_id uuid references stores(id) on delete set null;
alter table actions add column if not exists company_id uuid references companies(id) on delete cascade;
alter table actions add column if not exists store_id uuid references stores(id) on delete set null;

create index if not exists voices_company_store_created on voices (company_id, store_id, created_at);
create index if not exists reports_company_store_month on reports (company_id, store_id, month);
create index if not exists stores_company on stores (company_id);
create index if not exists members_company on members (company_id);

-- ⑤ 見本の会社と店舗を作り、今までのデータをそこへ移す
insert into companies (id, name)
values ('00000000-0000-4000-8000-000000000001', '株式会社サンプルマート（仮）')
on conflict (id) do nothing;

insert into stores (id, company_id, name)
values ('00000000-0000-4000-8000-000000000101', '00000000-0000-4000-8000-000000000001', 'みどり台店（仮）')
on conflict (id) do nothing;

update voices set company_id = '00000000-0000-4000-8000-000000000001',
                  store_id = '00000000-0000-4000-8000-000000000101'
 where company_id is null;

update reports set company_id = '00000000-0000-4000-8000-000000000001',
                   store_id = '00000000-0000-4000-8000-000000000101'
 where company_id is null;

update actions a set company_id = r.company_id, store_id = r.store_id
  from reports r
 where a.report_id = r.id and a.company_id is null;
