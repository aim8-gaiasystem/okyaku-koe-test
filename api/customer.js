// お客様用：アプリやQRから届く声（ログインなし。店舗ごとのお客様用リンクの鍵で受け付ける）（Vercel Functions）
// GET  /api/customer?t=<鍵> … 会社名・店名を返す
// POST /api/customer  {t, kind, item, content, rating} … 声を保存する
// 任意の環境変数：CUSTOMER_DAILY_LIMIT（1店舗あたり1日の受付上限。既定200）

import {
  CUSTOMER_KINDS, HttpError, handle, storeByToken, ipHash, countRows,
  classify, insertVoice, maskPersonal,
} from './_lib.js';

export const config = { maxDuration: 30 };

const PER_10MIN = 3;   // 同じ送信元から10分間に受け付ける件数
const PER_DAY = 10;    // 同じ送信元から1日に受け付ける件数

const since = (ms) => encodeURIComponent(new Date(Date.now() - ms).toISOString());

export default handle(async (req, res) => {
  const token = String((req.method === 'GET' ? req.query.t : req.body && req.body.t) || '').trim();
  const store = await storeByToken('customer', token);
  if (!store) throw new HttpError(404, 'このリンクは使えません。お店のアプリやQRコードから開き直してください');

  if (req.method === 'GET') {
    return res.status(200).json({ name: store.name, company: store.company_name, kinds: CUSTOMER_KINDS });
  }

  if (req.method === 'POST') {
    const body = req.body || {};
    if (body.website) return res.status(200).json({ ok: true }); // 機械的な送信（見えない欄に入力あり）は保存しない

    const kind = CUSTOMER_KINDS.includes(body.kind) ? body.kind : 'ご意見・ご要望';
    const item = maskPersonal(String(body.item || '').trim()).slice(0, 100);
    let content = maskPersonal(String(body.content || '').trim());
    const rating = Number.isInteger(body.rating) && body.rating >= 1 && body.rating <= 5 ? body.rating : null;
    if (kind === '欲しい商品' && !item) throw new HttpError(400, '欲しい商品を入力してください');
    if (kind === '欲しい商品' && !content) content = `「${item}」を置いてほしい`;
    if (!content) throw new HttpError(400, 'ご意見を入力してください');
    if (content.length > 500) throw new HttpError(400, '500文字以内でお願いします');

    // いたずら・大量送信の対策
    const hash = ipHash(req);
    if (await countRows(`ip_hash=eq.${hash}&created_at=gte.${since(10 * 60 * 1000)}`) >= PER_10MIN ||
        await countRows(`ip_hash=eq.${hash}&created_at=gte.${since(24 * 3600 * 1000)}`) >= PER_DAY) {
      throw new HttpError(429, '短い時間にたくさん送られています。時間をおいてお試しください');
    }
    const dailyLimit = Number(process.env.CUSTOMER_DAILY_LIMIT) || 200;
    if (await countRows(`store_id=eq.${store.id}&source=eq.customer&created_at=gte.${since(24 * 3600 * 1000)}`) >= dailyLimit) {
      throw new HttpError(429, '本日の受付は終了しました。またのご意見をお待ちしています');
    }

    const { category, summary } = await classify({ content, kind, item });
    await insertVoice({
      content, category, summary, kind, item: item || null, rating,
      source: 'customer', ip_hash: hash, company_id: store.company_id, store_id: store.id,
    });
    return res.status(200).json({ ok: true });
  }

  res.setHeader('Allow', 'GET, POST');
  throw new HttpError(405, 'この操作はできません');
});
