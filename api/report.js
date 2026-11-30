// 月次レポート：作成と取得（Vercel Functions）
// GET  /api/report?month=2026-10&store=all|<店舗ID> … その月・その店（または全店）の最新レポートと、提案（actions）を返す
// POST /api/report  {month:"2026-10", store, context} … その月の声をAIで分析してレポートを作り、提案と一緒に保存する
// ログインが必要。店長は自分の店だけ、本社は全店と各店を見られる

import { CATEGORIES, HttpError, handle, getContext, resolveStore, supabase, claudeStructured } from './_lib.js';

export const config = { maxDuration: 120 };

// 日本時間で月の始まりと終わり、前月を求める
function monthRange(month) {
  const [y, m] = month.split('-').map(Number);
  const pad = (n) => String(n).padStart(2, '0');
  const start = `${y}-${pad(m)}-01T00:00:00+09:00`;
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  const end = `${ny}-${pad(nm)}-01T00:00:00+09:00`;
  const py = m === 1 ? y - 1 : y;
  const pm = m === 1 ? 12 : m - 1;
  const prevStart = `${py}-${pad(pm)}-01T00:00:00+09:00`;
  const prevMonth = `${py}-${pad(pm)}`;
  return { start, end, prevStart, prevMonth };
}

// scope = { companyId, storeId }。storeId が null なら全店
const voiceScope = ({ companyId, storeId }) => `company_id=eq.${companyId}${storeId ? `&store_id=eq.${storeId}` : ''}`;
const reportScope = ({ companyId, storeId }) => `company_id=eq.${companyId}&store_id=${storeId ? `eq.${storeId}` : 'is.null'}`;

async function fetchVoices(scope, from, to) {
  const q = `voices?select=*&${voiceScope(scope)}&created_at=gte.${encodeURIComponent(from)}&created_at=lt.${encodeURIComponent(to)}&order=created_at.asc&limit=1000`;
  const r = await supabase(q);
  if (!r.ok) throw new Error(`声の取得に失敗しました（${r.status}）`);
  return r.json();
}

// 前月のレポートで出した提案と、その状況（やる／見送り／実施済み）を取る
async function fetchPrevActions(scope, prevMonth) {
  const r = await supabase(`reports?select=id&${reportScope(scope)}&month=eq.${prevMonth}&order=created_at.desc&limit=1`);
  if (!r.ok) return [];
  const [rep] = await r.json();
  if (!rep) return [];
  const a = await supabase(`actions?select=*&report_id=eq.${rep.id}&order=id.asc`);
  return a.ok ? a.json() : [];
}

function countBy(rows, key) {
  const out = {};
  for (const r of rows) {
    const k = r[key] || '未記入';
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

// 優先度の点数（高いほど先にやる）。効果を重く見て、手軽さ・費用・始めやすさを足す
const COST = { 低: 2, 中: 1, 高: 0 };
const START = { 今週: 2, 今月: 1, 来月以降: 0 };
function score(d) {
  return (Number(d.impact) || 0) * 2 + (Number(d.ease) || 0) + (COST[d.cost] ?? 0) + (START[d.start] ?? 0);
}

const SYSTEM =
  'あなたはスーパーマーケットの店長を支える分析担当です。店員が1か月間に記録したお客様の声と現場の困りごとを読み、' +
  '店長が「次に何を、どの順でやるか」を決められるレポートを作ります。\n' +
  '・似た内容の声を束ねて「テーマ」にし、件数の多い順・影響の大きい順に最大5つ挙げる\n' +
  '・記録には、店員が聞いた「お客様の声」、店員自身の「困りごと」「アイデア」、置いていない商品やできないサービスを聞かれた「ありません」、' +
  'お客様がアプリやQRから直接送った「欲しい商品」「ご意見・ご要望」（満足度つきの場合あり）が混ざっている\n' +
  '・「お断りした」声と「ありません」「欲しい商品」は、新商品・新サービスの種として別にまとめる。同じ商品名は束ねて数える\n' +
  '・店員の「困りごと」は働きやすさの課題として扱い、お客様への影響とあわせて見る\n' +
  '・お店の事情（人手・予算・設備など）が与えられた場合は必ず踏まえる。事情に照らして実行が難しい行動は選ばないか、' +
  '事情の範囲でできる工夫に置き換える\n' +
  '・今月やることは、優先度の高い順に5つ。記録から根拠を示せない行動は入れない（根拠が足りなければ5つ未満でよい）。それ以外の候補は「余力があればやること」に短く書く\n' +
  '・今月やることは、テーマに対する具体的な行動。効果（1〜5）、手軽さ（1〜5、5が最も手軽）、費用（低・中・高）、' +
  '始めやすさ（今週・今月・来月以降）を付け、担当の目安、期限、効果の確かめ方を書く\n' +
  '・新商品・新サービスの案は、優先度の高い順に3つ。同じ観点で評価し、大きな投資の前に小さく試す方法を必ず書く\n' +
  '・先月の提案とその状況が与えられた場合は、記録と照らして効果を振り返る（声が減ったか、続けるべきか）\n' +
  '・原因の見立ては断定せず「〜の可能性」と書く。記録にないことを作らない。件数は与えられた記録から数える\n' +
  '・各項目は簡潔に。1つの文は60字以内\n' +
  '結果は save_report ツールで返す。';

const str = { type: 'string' };
const int15 = (desc) => ({ type: 'integer', minimum: 1, maximum: 5, description: desc });
const strList = (desc, max) => ({ type: 'array', description: desc, maxItems: max, items: str });
const evalProps = {
  title: { type: 'string', description: '短い名前' },
  reason: { type: 'string', description: 'なぜやるか（根拠となる声や件数）' },
  impact: int15('効果の大きさ（5が最大）'),
  ease: int15('手軽さ（5が最も手軽）'),
  cost: { type: 'string', enum: ['低', '中', '高'], description: '費用' },
  start: { type: 'string', enum: ['今週', '今月', '来月以降'], description: '始めやすさ' },
  measure: { type: 'string', description: '効果の確かめ方' },
};
const REPORT_TOOL = {
  name: 'save_report',
  description: '月次レポートを保存する',
  input_schema: {
    type: 'object',
    required: ['highlights', 'themes', 'declined', 'actions', 'later', 'new_services', 'review', 'next_checks'],
    properties: {
      highlights: strList('今月の要点（各40字以内）', 3),
      store_notes: {
        type: 'array', maxItems: 20,
        description: '全店レポートのときだけ書く：店舗ごとの特徴と、その店で特にやるべきこと。1店舗のレポートでは空の配列',
        items: {
          type: 'object', required: ['store', 'feature', 'focus'],
          properties: {
            store: { type: 'string', description: '店舗名' },
            feature: { type: 'string', description: 'この店の声の特徴（他店との違い。60字以内）' },
            focus: { type: 'string', description: 'この店で特にやるべきこと（40字以内）' },
          },
        },
      },
      themes: {
        type: 'array', maxItems: 5, description: '注目テーマ（件数の多い順・影響の大きい順）',
        items: {
          type: 'object', required: ['title', 'count', 'examples', 'cause'],
          properties: {
            title: { type: 'string', description: 'テーマ名' },
            count: { type: 'integer', description: '該当する記録の件数' },
            examples: strList('代表的な声（原文から）', 3),
            cause: { type: 'string', description: '原因の見立て' },
          },
        },
      },
      declined: {
        type: 'array', maxItems: 8, description: 'お断りした要望',
        items: {
          type: 'object', required: ['request', 'count'],
          properties: {
            request: { type: 'string', description: 'お断りした要望' },
            count: { type: 'integer', description: '件数' },
          },
        },
      },
      actions: {
        type: 'array', maxItems: 5, description: '今月やること（改善）。優先度の高い順に5つ',
        items: {
          type: 'object', required: ['title', 'reason', 'impact', 'ease', 'cost', 'start', 'owner', 'due', 'measure'],
          properties: {
            ...evalProps,
            owner: { type: 'string', description: '担当の目安（例：惣菜部門リーダー）' },
            due: { type: 'string', description: '期限の目安（例：11月第2週まで）' },
          },
        },
      },
      new_services: {
        type: 'array', maxItems: 3, description: '新商品・新サービスの案。優先度の高い順に3つ',
        items: {
          type: 'object', required: ['title', 'reason', 'impact', 'ease', 'cost', 'start', 'trial', 'measure'],
          properties: { ...evalProps, trial: { type: 'string', description: 'まず小さく試す方法' } },
        },
      },
      review: {
        type: 'array', maxItems: 8, description: '先月の提案の振り返り。先月の提案がなければ空',
        items: {
          type: 'object', required: ['title', 'status', 'comment'],
          properties: {
            title: { type: 'string', description: '先月の提案名' },
            status: { type: 'string', description: '先月の提案の状況' },
            comment: { type: 'string', description: '今月の記録から見た効果と、続けるべきか' },
          },
        },
      },
      later: strList('余力があればやること（今月やることに入らなかった候補。各40字以内）', 3),
      next_checks: strList('来月確かめること', 5),
    },
  },
};

async function insertActions(scope, reportId, month, ai) {
  const rows = [
    ...(ai.actions || []).map((d) => ({ kind: 'action', d })),
    ...(ai.new_services || []).map((d) => ({ kind: 'service', d })),
  ].map(({ kind, d }) => ({
    report_id: reportId, month, kind, title: d.title, data: { ...d, score: score(d) },
    company_id: scope.companyId, store_id: scope.storeId,
  }));
  if (!rows.length) return [];
  const r = await supabase('actions', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify(rows),
  });
  if (!r.ok) {
    if (r.status === 404) throw new Error('Supabaseに「actions」の表がまだありません。追加の文を実行してください');
    throw new Error(`提案の保存に失敗しました（${r.status}）`);
  }
  return r.json();
}

async function fetchActions(reportId) {
  const r = await supabase(`actions?select=*&report_id=eq.${reportId}&order=id.asc`);
  return r.ok ? r.json() : [];
}

export default handle(async (req, res) => {
  const ctx = await getContext(req);
  if (!ctx.companyId) throw new HttpError(400, 'まだ会社が登録されていません');
  const src = req.method === 'GET' ? (req.query || {}) : (req.body || {});
  const month = String(src.month || '');
  if (!/^\d{4}-\d{2}$/.test(month)) throw new HttpError(400, '月を選んでください');
  const storeId = resolveStore(ctx, src.store);
  const scope = { companyId: ctx.companyId, storeId };
  const storeName = storeId ? (ctx.stores.find((x) => x.id === storeId) || {}).name : '全店';
  const org = { company: ctx.company.name, store: storeName };

  if (req.method === 'GET') {
    const r = await supabase(`reports?select=*&${reportScope(scope)}&month=eq.${month}&order=created_at.desc&limit=1`);
    if (!r.ok) throw new HttpError(500, `レポートの取得に失敗しました（${r.status}）`);
    const [row] = await r.json();
    if (!row) return res.status(200).json(null);
    return res.status(200).json({ ...row, org, actions: await fetchActions(row.id) });
  }

  if (req.method === 'POST') {
    const context = String(src.context || '').trim().slice(0, 500);
    const { start, end, prevStart, prevMonth } = monthRange(month);
    const rows = await fetchVoices(scope, start, end);
    if (!rows.length) throw new HttpError(400, 'この月の記録がありません');
    const prevRows = await fetchVoices(scope, prevStart, start);
    const prevActions = await fetchPrevActions(scope, prevMonth);
    const names = Object.fromEntries(ctx.stores.map((x) => [x.id, x.name]));

    const stats = {
      total: rows.length,
      prevTotal: prevRows.length,
      byCategory: countBy(rows, 'category'),
      prevByCategory: countBy(prevRows, 'category'),
      bySection: countBy(rows, 'section'),
      byOutcome: countBy(rows, 'outcome'),
      bySource: countBy(rows.map((r) => ({ s: r.source === 'customer' ? 'お客様から' : '店員から' })), 's'),
      byKind: countBy(rows.map((r) => ({ k: r.kind || 'お客様の声' })), 'k'),
      byStore: storeId ? null : countBy(rows.map((r) => ({ n: names[r.store_id] || 'その他' })), 'n'),
      rating: (() => {
        const xs = rows.map((r) => r.rating).filter((n) => n >= 1 && n <= 5);
        return xs.length ? { count: xs.length, avg: Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 } : null;
      })(),
    };

    const lines = rows.map((r, i) => {
      const tags = [
        !storeId && `店舗:${names[r.store_id] || 'その他'}`,
        r.source === 'customer' ? 'お客様から直接' : '店員の記録',
        `種類:${r.kind || 'お客様の声'}`,
        `分類:${r.category || '未分類'}`,
        r.section && `売場:${r.section}`,
        r.outcome && `対応:${r.outcome}`,
        r.item && `商品:${r.item}`,
        r.rating && `満足度:${r.rating}/5`,
      ].filter(Boolean).map((t) => `[${t}]`).join('');
      return `${i + 1}. ${tags} ${r.content}`;
    });
    const prevText = prevActions.length
      ? `\n\n【先月（${prevMonth}）の提案と状況】\n` +
        prevActions.map((a) => `・${a.title}（${a.kind === 'service' ? '新サービス案' : '改善'}）：${a.status}`).join('\n')
      : '';

    const ai = await claudeStructured({
      model: 'claude-sonnet-5-5',
      maxTokens: 12000,
      system: SYSTEM + (storeId
        ? '\n・これは1店舗のレポート。その店の店長が読んで、すぐ動ける内容にする。store_notes は空にする'
        : '\n・これは複数店舗をまとめた全店のレポートで、本社の経営陣が読む。会社全体で共通する課題と、店舗ごとの違いの両方を示す' +
          '\n・store_notes に、すべての店舗について特徴とやるべきことを書く' +
          '\n・今月やることは、全店で取り組むことを優先する。特定の店だけでやることは、担当欄にその店舗名を書く' +
          '\n・新商品・新サービスの案は、複数店舗で声があるものを優先し、まず試す店舗を書く'),
      tool: REPORT_TOOL,
      content:
        `対象：${org.company} ${org.store}\n対象月：${month}\n記録件数：${rows.length}件\n` +
        (context ? `\n【お店の事情】\n${context}\n` : '') +
        `\n${lines.join('\n')}${prevText}`,
    });

    const content = { stats, ai, context, categories: CATEGORIES, version: 2 };
    const r = await supabase('reports', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({ month, content, company_id: ctx.companyId, store_id: storeId }),
    });
    if (!r.ok) throw new HttpError(500, `レポートの保存に失敗しました（${r.status}）`);
    const [row] = await r.json();
    const actions = await insertActions(scope, row.id, month, ai);
    return res.status(200).json({ ...row, org, actions });
  }

  res.setHeader('Allow', 'GET, POST');
  throw new HttpError(405, 'この操作はできません');
});
