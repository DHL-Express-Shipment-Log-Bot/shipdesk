// ShipDesk POS: perks (Supabase Edge Function)
// Connects the Counter to Perks (perks.shiput.com and perks.expressparcelgroup.com).
// The Counter calls this with the signed-in user's login; this checks they can sell at the store, then calls the Perks app
// with PERKS_API_KEY (a secret only this function and the Perks app know). Rewards and offers taken in Perks are recorded
// in the Counter's database so the ticket can take them off once, without a manager PIN.
// Secrets: PERKS_API_KEY (same value as POS_API_KEY in Vercel). Optional: PERKS_URL_SHIPUTAH, PERKS_URL_ESP.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}

// which Perks "service" a Counter department counts as (for points promotions and personal offers)
export function serviceFor(dept: string) {
  const d = dept.toLowerCase();
  if (/mailbox/.test(d)) return 'mailbox';
  if (/notary/.test(d)) return 'notary';
  if (/shred/.test(d)) return 'shred';
  if (/pro\s*pack|packing service|^packing$/.test(d)) return 'pack';
  if (/print|cop(y|ies)|fax|poster|banner|business card|lamin|scan/.test(d)) return 'print';
  if (/usps|ups|fedex|dhl|ship|international|ground|express|priority|freight|postage/.test(d)) return 'ship';
  return 'supplies';
}
export function storeForPerks(storeId: string, program: string, name: string) {
  if (program === 'shiputah') return 'Ship Utah';
  const m = /^store(\d+)$/i.exec(storeId);
  return m ? 'Store' + m[1].padStart(3, '0') : name;
}

type Env = { url: string; anon: string; service: string; perksKey: string; perksUrl: Record<string, string> };

export async function handle(req: Request, env: Env, doFetch: typeof fetch = fetch): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json(405, { error: 'Use POST' });
  const auth = req.headers.get('Authorization');
  if (!auth) return json(401, { error: 'Sign in first' });
  if (!env.perksKey) return json(500, { error: 'Perks is not connected yet: add the PERKS_API_KEY secret in Supabase.' });
  let b: Record<string, unknown>;
  try { b = await req.json(); } catch { return json(400, { error: 'Bad request' }); }
  const store = String(b.store || '');

  // the signed-in user's own database calls (their rights), and the service calls only this function can make
  const rpc = (fn: string, args: unknown) => doFetch(`${env.url}/rest/v1/rpc/${fn}`, { method: 'POST', headers: { apikey: env.anon, Authorization: auth, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
  const svc = (fn: string, args: unknown) => doFetch(`${env.url}/rest/v1/rpc/${fn}`, { method: 'POST', headers: { apikey: env.service, Authorization: `Bearer ${env.service}`, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
  const dbErr = async (r: Response) => {
    const e = ((await r.json().catch(() => null)) || {}) as { message?: string; code?: string };
    const m = e.message || `database error ${r.status}`;
    if (e.code === 'PGRST202' || /Could not find the function/i.test(m)) return json(500, { error: 'The Perks database update is missing. Run 33_counter_store_credit_perks.sql in Supabase.' });
    return json(400, { error: m });
  };

  const who = await rpc('pos_perks_whoami', { p_store: store });
  if (!who.ok) return await dbErr(who);
  const me = await who.json() as { ok: boolean; name: string; program: string; store_name: string };
  if (!me.ok) return json(403, { error: 'Not allowed at this store' });
  const base = env.perksUrl[me.program];
  if (!base) return json(500, { error: 'No Perks program for this store' });
  const perks = async (body: Record<string, unknown>) => {
    let r: Response;
    try {
      r = await doFetch(`${base}/api/pos`, { method: 'POST', headers: { Authorization: `Bearer ${env.perksKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ program: me.program, store: storeForPerks(store, me.program, me.store_name), staff: me.name, ...body }) });
    } catch { return { ok: false, status: 502, j: { error: 'Perks can\u2019t be reached right now' } as Record<string, unknown> }; }
    const j = await r.json().catch(() => ({ error: `Perks error ${r.status}` })) as Record<string, unknown>;
    if (r.status === 401) return { ok: false, status: 500, j: { error: 'Perks refused the Counter\u2019s key: check PERKS_API_KEY in Supabase matches POS_API_KEY in Vercel' } };
    return { ok: r.ok, status: r.status, j };
  };
  const action = String(b.action || '');

  if (action === 'lookup' || action === 'join') {
    const r = await perks(action === 'lookup' ? { action, phone: b.phone, memberId: b.memberId } : { action, name: b.name, phone: b.phone, email: b.email, optIn: b.optIn });
    if (!r.ok) return json(r.status, r.j);
    const m = r.j.member as { id: string } | null;
    if (m && b.customer_id) await rpc('pos_perks_link', { p_store: store, p_customer: Number(b.customer_id), p_member: m.id });
    return json(200, r.j);
  }

  if (action === 'redeem' || action === 'monthly' || action === 'cross') {
    const r = await perks({ action, memberId: b.memberId, rewardIndex: b.rewardIndex });
    if (!r.ok) return json(r.status, r.j);
    if (r.j.code) {
      const put = await svc('pos_perks_code_put', { p_code: r.j.code, p_program: me.program, p_member: String(b.memberId || '').toUpperCase(), p_kind: r.j.kind === 'reward' ? 'reward' : 'offer',
        p_label: r.j.label, p_value: r.j.kind === 'reward' ? r.j.value : null, p_store: store });
      if (!put.ok) {
        // couldn't record it here: give it back in Perks so nothing is lost
        await perks({ action: 'undo', memberId: b.memberId, code: r.j.code });
        return await dbErr(put);
      }
    }
    return json(200, r.j);
  }

  if (action === 'undo') {
    const code = String(b.code || '');
    const u = await svc('pos_perks_code_undo', { p_code: code });
    if (!u.ok) return await dbErr(u);
    if (!(await u.json())) return json(400, { error: 'That reward was already used on a paid ticket' });
    const r = await perks({ action: 'undo', memberId: b.memberId, code });
    if (!r.ok) {
      await svc('pos_perks_code_put', { p_code: code, p_program: me.program, p_member: String(b.memberId || '').toUpperCase(), p_kind: 'reward', p_label: null, p_value: null, p_store: store });
      return json(r.status, r.j);
    }
    return json(200, r.j);
  }

  if (action === 'earn') {
    const tr = await rpc('pos_perks_ticket', { p_ticket: Number(b.ticket_id) });
    if (!tr.ok) return await dbErr(tr);
    const t = await tr.json() as { id: number; number: number; store_id: string; total: number; perks_member: string | null; perks_points: number | null; credit_paid: number; lines: { department: string; net: number; qty: number }[] };
    const member = String(b.memberId || t.perks_member || '').toUpperCase();
    if (!/^[A-Z]{2}\d{6}$/.test(member)) return json(200, { ok: true, skipped: 'No Perks member on this ticket' });
    if (t.perks_points != null) return json(200, { ok: true, points: t.perks_points, already: true });
    const amount = Math.max(0, Math.round((Number(t.total) - Number(t.credit_paid || 0)) * 100) / 100);
    if (Number(t.total) <= 0) { await svc('pos_perks_ticket_done', { p_ticket: t.id, p_member: member, p_points: 0, p_error: null }); return json(200, { ok: true, points: 0, skipped: 'Refunds don\u2019t earn points' }); }
    const services = [...new Set(t.lines.filter((l) => Number(l.net) > 0).map((l) => serviceFor(l.department)))];
    const r = await perks({ action: 'earn', memberId: member, amount, services, ref: `POS-${t.store_id}-${t.id}`, ticketNo: String(t.number) });
    if (!r.ok) {
      await svc('pos_perks_ticket_done', { p_ticket: t.id, p_member: member, p_points: null, p_error: String(r.j.error || 'Perks error').slice(0, 300) });
      return json(r.status, r.j);
    }
    await svc('pos_perks_ticket_done', { p_ticket: t.id, p_member: member, p_points: Number(r.j.points || 0), p_error: null });
    return json(200, { ok: true, points: r.j.points, member: r.j.member, messages: r.j.messages });
  }
  return json(400, { error: 'Unknown action' });
}

if (Deno.env.get('SHIPDESK_TEST') !== '1') {
  Deno.serve((req) => handle(req, {
    url: Deno.env.get('SUPABASE_URL') ?? '',
    anon: Deno.env.get('SUPABASE_ANON_KEY') ?? '',
    service: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    perksKey: Deno.env.get('PERKS_API_KEY') ?? '',
    perksUrl: { shiputah: Deno.env.get('PERKS_URL_SHIPUTAH') || 'https://perks.shiput.com', esp: Deno.env.get('PERKS_URL_ESP') || 'https://perks.expressparcelgroup.com' },
  }));
}
