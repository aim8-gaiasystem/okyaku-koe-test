// 提案の状況を更新する（Vercel Functions）
// PATCH /api/actions  {id: 1, status: "やる"} … ログインが必要。自分の会社（店長は自分の店）の提案だけ変えられる

import { HttpError, handle, getContext, supabase } from './_lib.js';

const STATUSES = ['未決定', 'やる', '見送り', '実施済み'];

export default handle(async (req, res) => {
  if (req.method !== 'PATCH') {
    res.setHeader('Allow', 'PATCH');
    throw new HttpError(405, 'この操作はできません');
  }
  const ctx = await getContext(req);
  const id = Number(req.body && req.body.id);
  const status = String((req.body && req.body.status) || '');
  if (!Number.isInteger(id) || id <= 0 || !STATUSES.includes(status)) throw new HttpError(400, '状況の指定が正しくありません');

  const g = await supabase(`actions?select=id,company_id,store_id&id=eq.${id}`);
  const [action] = g.ok ? await g.json() : [];
  const allowed = action && action.company_id === ctx.companyId &&
    (ctx.role !== 'manager' || action.store_id === ctx.stores[0].id);
  if (!allowed) throw new HttpError(403, 'この提案は変更できません');

  const r = await supabase(`actions?id=eq.${id}&company_id=eq.${ctx.companyId}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ status }),
  });
  if (!r.ok) throw new HttpError(500, `状況の更新に失敗しました（${r.status}）`);
  const [row] = await r.json();
  return res.status(200).json(row);
});
