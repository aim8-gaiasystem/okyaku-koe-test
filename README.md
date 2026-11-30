# お客様の声メモ（テスト）

お客様の声や現場の困りごとを入力すると、AI（Claude）が分類・要約してSupabaseに保存し、一覧に表示します。

- 画面と裏側の処理：Vercel（`index.html` と `api/voices.js`）
- データの保存：Supabase（`voices` テーブル）
- 分類と要約：Claude（Anthropic API）

## しくみ（会社・店舗・ログイン）

- 会社ごとにデータを分けて保存します。ログインした人には、自分の会社のデータしか見えません
- **本社**：全店のデータとレポートを見られ、設定（会社名・店舗・専用リンク・ログインできる人）を変えられます
- **店長**：自分の店のデータとレポートだけ見られます
- **ガイアシステムの管理者**（`SUPER_ADMIN_EMAILS` に書いたメールアドレス）：会社を追加し、どの会社のデータも見られます
- **店員さん**：ログインなし。店舗ごとの「店員さん用リンク」から記録します
- **お客様**：ログインなし。店舗ごとの「お客様用リンク」から送ります

## Vercelに設定する環境変数

| 名前 | 中身 |
| --- | --- |
| `ANTHROPIC_API_KEY` | AnthropicのAPIキー |
| `SUPABASE_URL` | SupabaseのProject URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabaseの秘密のキー（sb_secret_…。画面側には出さない） |
| `SUPER_ADMIN_EMAILS` | ガイアシステムの管理者のメールアドレス（複数ならカンマ区切り） |
| `CUSTOMER_DAILY_LIMIT` | 任意。お客様用画面で1店舗が1日に受け付ける上限（既定200件） |

`APP_PASSCODE`・`ADMIN_PASSCODE`・`STORES`・`COMPANY_NAME`・`STORE_NAME` は使わなくなりました（消してかまいません）。

## 画面

- `/admin.html` … 管理画面（ログイン、集まった声、月次レポートとPDF、設定）
- `/?t=<店員さん用の鍵>` … 店員さんの入力画面（声の種類、音声入力、「ありません」、写真）
- `/koe.html?t=<お客様用の鍵>` … お客様用の画面（アプリやQRからこのリンクを開く）

専用リンクは、管理画面の「設定 → 店舗と専用リンク」でコピー・作り直しができます。
写真はSupabase Storageの非公開の置き場 `voice-photos` に、会社ごとのフォルダで保存されます（初回に自動で作成）。

## Supabaseの表

追加の表と列は `sql/` の文を番号順に実行します（最新は `05_companies_stores_login.sql`）。

```sql
create table voices (
  id bigint generated always as identity primary key,
  created_at timestamptz default now(),
  content text not null,
  category text,
  summary text
);
alter table voices enable row level security;
```

行レベルセキュリティを有効にし、ポリシーを作らないことで、画面から直接は読み書きできず、Vercelの裏側（service_roleキー）からだけ操作できます。
