// ログイン（Vercel Functions）
// POST /api/auth {action:'login', email, password}      … ログインして、鍵（トークン）を返す
// POST /api/auth {action:'refresh', refresh_token}       … 期限が切れた鍵を新しくする
// POST /api/auth {action:'password', password}           … 自分のパスワードを変える（ログイン中のみ）

import { HttpError, handle, authApi } from './_lib.js';

const pick = (d) => ({ access_token: d.access_token, refresh_token: d.refresh_token, expires_at: d.expires_at });

export default handle(async (req, res) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    throw new HttpError(405, 'この操作はできません');
  }
  const body = req.body || {};

  if (body.action === 'login') {
    const email = String(body.email || '').trim();
    const password = String(body.password || '');
    if (!email || !password) throw new HttpError(400, 'メールアドレスとパスワードを入力してください');
    const r = await authApi('token?grant_type=password', { method: 'POST', body: { email, password } });
    if (!r.ok) {
      if (r.status === 429) throw new HttpError(429, 'ログインの試行が多すぎます。しばらく待ってからお試しください');
      throw new HttpError(401, 'メールアドレスかパスワードが違います');
    }
    return res.status(200).json(pick(await r.json()));
  }

  if (body.action === 'refresh') {
    const r = await authApi('token?grant_type=refresh_token', { method: 'POST', body: { refresh_token: String(body.refresh_token || '') } });
    if (!r.ok) throw new HttpError(401, 'ログインの有効期限が切れました。もう一度ログインしてください');
    return res.status(200).json(pick(await r.json()));
  }

  if (body.action === 'password') {
    const h = String(req.headers.authorization || '');
    const token = h.startsWith('Bearer ') ? h.slice(7) : '';
    const password = String(body.password || '');
    if (!token) throw new HttpError(401, 'ログインしてください');
    if (password.length < 8) throw new HttpError(400, 'パスワードは8文字以上にしてください');
    const r = await authApi('user', { method: 'PUT', userToken: token, body: { password } });
    if (!r.ok) throw new HttpError(400, 'パスワードを変更できませんでした。もう一度ログインしてからお試しください');
    return res.status(200).json({ ok: true });
  }

  throw new HttpError(400, '操作の指定が正しくありません');
});
