// お客様の声メモ：店員さんの記録と、管理者の一覧（Vercel Functions）
// 店員さん：店舗ごとの専用リンクの鍵（x-store-token）で記録する。ログインは不要
//   GET  /api/voices?count=month … その店の今月の件数と店名
//   POST /api/voices             … 声を記録する
// 本社・店長：ログインして一覧を見る
//   GET  /api/voices?store=all|<店舗ID> … 集まった声の一覧（最新200件）

import {
  OUTCOMES, SECTIONS, STAFF_KINDS, HttpError, handle, getContext, resolveStore, storeByToken,
  supabase, countRows, classify, savePhoto, signPhotos, insertVoice, maskPersonal,
} from './_lib.js';

export const config = { maxDuration: 30 };

async function staffStore(req) {
  const store = await storeByToken('staff', req.headers['x-store-token']);
  if (!store) throw new HttpError(401, 'このリンクは使えません。お店の専用リンク（QRコード）から開き直してください');
  return store;
}

export default handle(async (req, res) => {
  // 入力画面向け：その店の今月の件数だけを返す（中身は返さない）
  if (req.method === 'GET' && req.query && req.query.count === 'month') {
    const store = await staffStore(req);
    const now = new Date(Date.now() + 9 * 3600 * 1000); // 日本時間
    const start = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01T00:00:00+09:00`;
    const total = await countRows(`store_id=eq.${store.id}&created_at=gte.${encodeURIComponent(start)}`);
    return res.status(200).json({ month: start.slice(0, 7), count: total, store: store.name, company: store.company_name });
  }

  if (req.method === 'GET') {
    const ctx = await getContext(req);
    if (!ctx.companyId) return res.status(200).json([]);
    const storeId = resolveStore(ctx, req.query && req.query.store);
    const r = await supabase(`voices?select=*&company_id=eq.${ctx.companyId}${storeId ? `&store_id=eq.${storeId}` : ''}&order=created_at.desc&limit=200`);
    if (!r.ok) throw new HttpError(500, `一覧の取得に失敗しました（${r.status}）`);
    const list = await r.json();
    const urls = await signPhotos(list.map((x) => x.photo_path).filter(Boolean));
    const names = Object.fromEntries(ctx.stores.map((s) => [s.id, s.name]));
    return res.status(200).json(list.map(({ ip_hash, ...x }) => ({ ...x, store_name: names[x.store_id] || '', photo_url: urls[x.photo_path] || null })));
  }

  if (req.method === 'POST') {
    const store = await staffStore(req);
    const body = req.body || {};
    const kind = STAFF_KINDS.includes(body.kind) ? body.kind : 'お客様の声';
    const item = maskPersonal(String(body.item || '').trim()).slice(0, 100);
    let content = maskPersonal(String(body.content || '').trim());
    if (kind === 'ありません' && !item) throw new HttpError(400, '聞かれた商品・サービスを入力してください');
    if (kind === 'ありません' && !content) content = `「${item}」はありますか、と聞かれたが扱っていなかった`;
    if (!content) throw new HttpError(400, '内容を入力してください');
    if (content.length > 1000) throw new HttpError(400, '1000文字以内で入力してください');
    const section = SECTIONS.includes(body.section) ? body.section : null;
    const outcome = kind === 'ありません' ? 'お断りした' : (OUTCOMES.includes(body.outcome) ? body.outcome : null);

    const photo = body.photo ? await savePhoto(body.photo, store.company_id) : null;
    const { category, summary } = await classify({ content, section, kind, item, photo });
    const saved = await insertVoice({
      content, category, summary, outcome, section, kind, item: item || null,
      source: 'staff', photo_path: photo ? photo.path : null,
      company_id: store.company_id, store_id: store.id,
    });
    return res.status(200).json({ id: saved.id, category, summary });
  }

  res.setHeader('Allow', 'GET, POST');
  throw new HttpError(405, 'この操作はできません');
});
