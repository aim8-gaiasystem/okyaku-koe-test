// ログインした人の情報と、会社・店舗・利用者の設定（Vercel Functions）
// GET  /api/settings … 自分の役割、会社、見られる店舗（専用リンクの鍵つき）、本社なら利用者の一覧
// POST /api/settings {action, ...} … 本社（とガイアシステムの管理者）だけが使える設定の変更

import {
  HttpError, handle, getContext, canManage, isUuid, supabase, authApi,
} from './_lib.js';

async function must(r, what) {
  if (r.ok) return r.status === 204 ? null : r.json().catch(() => null);
  const detail = await r.text();
  console.error(what, r.status, detail);
  throw new HttpError(500, `${what}に失敗しました（${r.status}）`);
}

const newToken = () => crypto.randomUUID().replace(/-/g, '');

async function members(companyId) {
  const r = await supabase(`members?select=user_id,email,role,store_id,created_at&company_id=eq.${companyId}&order=created_at.asc`);
  return must(r, '利用者の取得');
}

// ログインできる人を1人作る（ガイアシステムの管理画面からではなく、本社の設定画面から作れる）
async function createMember({ companyId, email, password, role, storeId }) {
  email = String(email || '').trim().toLowerCase();
  password = String(password || '');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, 'メールアドレスの形が正しくありません');
  if (password.length < 8) throw new HttpError(400, '最初のパスワードは8文字以上にしてください');
  if (!['hq', 'manager'].includes(role)) throw new HttpError(400, '役割を選んでください');
  if (role === 'manager' && !storeId) throw new HttpError(400, '店長の場合は、担当の店舗を選んでください');

  const r = await authApi('admin/users', { method: 'POST', body: { email, password, email_confirm: true } });
  if (!r.ok) {
    const detail = await r.text();
    console.error('create user failed', r.status, detail);
    if (/already|exists|registered/i.test(detail)) throw new HttpError(400, 'このメールアドレスは、すでに登録されています');
    throw new HttpError(500, `アカウントを作れませんでした（${r.status}）`);
  }
  const user = await r.json();
  const ins = await supabase('members', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ user_id: user.id, company_id: companyId, role, store_id: role === 'manager' ? storeId : null, email }),
  });
  if (!ins.ok) {
    await authApi(`admin/users/${user.id}`, { method: 'DELETE' }); // 途中で失敗したら作ったアカウントを消す
    await must(ins, '利用者の登録');
  }
  return user.id;
}

export default handle(async (req, res) => {
  const ctx = await getContext(req);

  if (req.method === 'GET') {
    const out = {
      email: ctx.user.email,
      role: ctx.role,
      company: ctx.company,
      stores: ctx.stores,
    };
    if (canManage(ctx) && ctx.companyId) out.members = await members(ctx.companyId);
    if (ctx.isSuper) out.companies = await must(await supabase('companies?select=id,name&order=created_at.asc'), '会社の取得');
    return res.status(200).json(out);
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    throw new HttpError(405, 'この操作はできません');
  }
  if (!canManage(ctx)) throw new HttpError(403, '設定を変えられるのは本社の方だけです');
  const b = req.body || {};
  const name = String(b.name || '').trim().slice(0, 60);
  const companyFilter = `company_id=eq.${ctx.companyId}`;
  const ownStore = (id) => {
    if (!isUuid(id) || !ctx.stores.some((s) => s.id === id)) throw new HttpError(403, 'この店舗は変更できません');
    return id;
  };

  switch (b.action) {
    // 新しい会社と、最初の店舗・本社の担当者をまとめて作る（ガイアシステムの管理者だけ）
    case 'create_company': {
      if (!ctx.isSuper) throw new HttpError(403, '会社を追加できるのは、ガイアシステムの管理者だけです');
      const storeName = String(b.store_name || '').trim().slice(0, 60);
      if (!name || !storeName) throw new HttpError(400, '会社名と最初の店舗名を入力してください');
      const [company] = await must(await supabase('companies', {
        method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ name }),
      }), '会社の追加');
      await must(await supabase('stores', {
        method: 'POST', headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ company_id: company.id, name: storeName, staff_token: newToken(), customer_token: newToken() }),
      }), '店舗の追加');
      if (b.email) {
        try {
          await createMember({ companyId: company.id, email: b.email, password: b.password, role: 'hq' });
        } catch (e) {
          throw new HttpError(e.status || 500, `会社と店舗は作りましたが、本社の担当者は登録できませんでした：${e.message}`);
        }
      }
      return res.status(200).json({ company });
    }

    case 'rename_company': {
      if (!name) throw new HttpError(400, '会社名を入力してください');
      await must(await supabase(`companies?id=eq.${ctx.companyId}`, { method: 'PATCH', body: JSON.stringify({ name }) }), '会社名の変更');
      return res.status(200).json({ ok: true });
    }

    case 'add_store': {
      if (!name) throw new HttpError(400, '店舗名を入力してください');
      await must(await supabase('stores', {
        method: 'POST', headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ company_id: ctx.companyId, name, staff_token: newToken(), customer_token: newToken() }),
      }), '店舗の追加');
      return res.status(200).json({ ok: true });
    }

    case 'rename_store': {
      if (!name) throw new HttpError(400, '店舗名を入力してください');
      const id = ownStore(b.id);
      await must(await supabase(`stores?id=eq.${id}&${companyFilter}`, { method: 'PATCH', body: JSON.stringify({ name }) }), '店舗名の変更');
      return res.status(200).json({ ok: true });
    }

    // 専用リンクを作り直す（古いリンクは使えなくなる）。kind は staff か customer
    case 'reissue_link': {
      const id = ownStore(b.id);
      const col = b.kind === 'customer' ? 'customer_token' : 'staff_token';
      await must(await supabase(`stores?id=eq.${id}&${companyFilter}`, { method: 'PATCH', body: JSON.stringify({ [col]: newToken() }) }), 'リンクの作り直し');
      return res.status(200).json({ ok: true });
    }

    case 'add_member': {
      const storeId = b.role === 'manager' ? ownStore(b.store_id) : null;
      await createMember({ companyId: ctx.companyId, email: b.email, password: b.password, role: b.role, storeId });
      return res.status(200).json({ ok: true });
    }

    case 'reset_password': {
      const list = await members(ctx.companyId);
      if (!isUuid(b.user_id) || !list.some((m) => m.user_id === b.user_id)) throw new HttpError(403, 'この利用者は変更できません');
      const password = String(b.password || '');
      if (password.length < 8) throw new HttpError(400, '新しいパスワードは8文字以上にしてください');
      await must(await authApi(`admin/users/${b.user_id}`, { method: 'PUT', body: { password } }), 'パスワードの変更');
      return res.status(200).json({ ok: true });
    }

    case 'remove_member': {
      const list = await members(ctx.companyId);
      if (!isUuid(b.user_id) || !list.some((m) => m.user_id === b.user_id)) throw new HttpError(403, 'この利用者は削除できません');
      if (b.user_id === ctx.user.id) throw new HttpError(400, '自分自身は削除できません');
      await must(await authApi(`admin/users/${b.user_id}`, { method: 'DELETE' }), '利用者の削除');
      await supabase(`members?user_id=eq.${b.user_id}`, { method: 'DELETE' });
      return res.status(200).json({ ok: true });
    }

    default:
      throw new HttpError(400, '操作の指定が正しくありません');
  }
});
