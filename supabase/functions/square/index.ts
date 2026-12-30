// ShipDesk POS: square (Supabase Edge Function)
// Links each store's own Square account (Square sign-in page, OAuth), pairs the store's Square Terminal,
// and sends card payments from the Counter to that Terminal.
// Secrets needed (Edge Functions > Secrets): SQUARE_APPLICATION_ID, SQUARE_APPLICATION_SECRET.
// "Enforce JWT verification" must be OFF: Square sends the browser back here after the sign-in page.
// Every other request needs a signed-in POS user, checked against the database.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};
const SQ = 'https://connect.squareup.com';
const SQ_VERSION = '2025-01-23';
const SCOPES = ['MERCHANT_PROFILE_READ', 'PAYMENTS_READ', 'PAYMENTS_WRITE', 'DEVICE_CREDENTIAL_MANAGEMENT', 'PAYOUTS_READ'];

export type Env = {
  url: string; key: string; serviceKey: string;
  appId: string; appSecret: string;
  returnUrl: string; // the POS page Square's sign-in sends people back to
};
type Account = {
  store_id: string; merchant_id: string | null; merchant_name: string | null; access_token: string; refresh_token: string | null; expires_at: string | null;
  location_id: string | null; location_name: string | null; device_id: string | null; device_name: string | null;
  device_code_id: string | null; device_code: string | null; device_code_status: string | null; pair_by: string | null; connected_at: string; connected_by_name: string | null;
};

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}
function redirect(to: string) { return new Response(null, { status: 302, headers: { Location: to } }); }
// midnight at the start of a YYYY-MM-DD day in a time zone, as an ISO time
export function zonedStart(day: string, tz: string): string {
  const [y, m, d] = day.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d);
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(new Date(guess)).filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)]));
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return new Date(guess - (asUtc - guess)).toISOString();
}
export function localDay(iso: string, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
}
function rnd(n = 24) { const b = new Uint8Array(n); crypto.getRandomValues(b); return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(''); }

export async function handle(req: Request, env: Env, doFetch: typeof fetch = fetch): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (!env.appId || !env.appSecret) return json(500, { error: 'Square is not set up yet: add the SQUARE_APPLICATION_ID and SQUARE_APPLICATION_SECRET secrets in Supabase.' });
  if (!env.serviceKey) return json(500, { error: 'The function has no Supabase secret key.' });

  // ---- database with the project's secret key (the Square tokens table is closed to everyone else)
  const adminHeaders = (extra: Record<string, string> = {}) => ({ apikey: env.serviceKey, ...(env.serviceKey.startsWith('ey') ? { Authorization: `Bearer ${env.serviceKey}` } : {}), 'Content-Type': 'application/json', ...extra });
  const db = {
    async get(store: string): Promise<Account | null> {
      const r = await doFetch(`${env.url}/rest/v1/pos_square_accounts?store_id=eq.${encodeURIComponent(store)}&select=*`, { headers: adminHeaders() });
      if (!r.ok) throw new Error('Square table missing. Run 19_counter_square.sql in Supabase.');
      const rows = await r.json() as Account[]; return rows[0] || null;
    },
    // create = a new or renewed link (has the token); otherwise change the store's existing row
    async save(store: string, patch: Partial<Account>, create = false) {
      const r = create
        ? await doFetch(`${env.url}/rest/v1/pos_square_accounts?on_conflict=store_id`, {
          method: 'POST', headers: adminHeaders({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
          body: JSON.stringify({ store_id: store, ...patch, updated_at: new Date().toISOString() }) })
        : await doFetch(`${env.url}/rest/v1/pos_square_accounts?store_id=eq.${encodeURIComponent(store)}`, {
          method: 'PATCH', headers: adminHeaders({ Prefer: 'return=minimal' }),
          body: JSON.stringify({ ...patch, updated_at: new Date().toISOString() }) });
      if (!r.ok) throw new Error('Could not save the Square link: ' + (await r.text()).slice(0, 200));
    },
    async remove(store: string) { await doFetch(`${env.url}/rest/v1/pos_square_accounts?store_id=eq.${encodeURIComponent(store)}`, { method: 'DELETE', headers: adminHeaders() }); },
    async putState(state: string, store: string, user: string) {
      await doFetch(`${env.url}/rest/v1/pos_square_oauth?created_at=lt.${encodeURIComponent(new Date(Date.now() - 3600e3).toISOString())}`, { method: 'DELETE', headers: adminHeaders() });
      const r = await doFetch(`${env.url}/rest/v1/pos_square_oauth`, { method: 'POST', headers: adminHeaders({ Prefer: 'return=minimal' }), body: JSON.stringify({ state, store_id: store, user_name: user }) });
      if (!r.ok) throw new Error('Square table missing. Run 19_counter_square.sql in Supabase.');
    },
    async takeState(state: string): Promise<{ store_id: string; user_name: string | null; created_at: string } | null> {
      const r = await doFetch(`${env.url}/rest/v1/pos_square_oauth?state=eq.${encodeURIComponent(state)}&select=*`, { method: 'DELETE', headers: adminHeaders({ Prefer: 'return=representation' }) });
      if (!r.ok) return null; const rows = await r.json(); return rows[0] || null;
    },
  };

  // ---- Square calls
  const sq = async (acct: Account | { access_token: string }, method: string, path: string, body?: unknown) => {
    const r = await doFetch(`${SQ}${path}`, {
      method, headers: { Authorization: `Bearer ${acct.access_token}`, 'Square-Version': SQ_VERSION, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const out = await r.json().catch(() => ({})) as Record<string, unknown> & { errors?: { detail?: string; code?: string }[] };
    if (!r.ok) {
      const e = (out.errors || [])[0] || {};
      throw new Error(e.code === 'UNAUTHORIZED' || r.status === 401 ? 'Square refused the link for this store. Link Square again in Settings > Square.' : (e.detail || `Square error ${r.status}`));
    }
    return out;
  };
  const tokenCall = async (body: Record<string, string>) => {
    const r = await doFetch(`${SQ}/oauth2/token`, { method: 'POST', headers: { 'Square-Version': SQ_VERSION, 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: env.appId, client_secret: env.appSecret, ...body }) });
    const out = await r.json().catch(() => ({})) as { access_token?: string; refresh_token?: string; expires_at?: string; merchant_id?: string; errors?: { detail?: string }[]; message?: string };
    if (!r.ok || !out.access_token) throw new Error((out.errors && out.errors[0] && out.errors[0].detail) || out.message || `Square sign-in error ${r.status}`);
    return out;
  };
  // the account, with a fresh access token (they last 30 days; renewed when under 7 days are left)
  const account = async (store: string) => {
    const a = await db.get(store);
    if (!a) throw new Error('Square is not linked for this store yet. The owner links it in Settings > Square.');
    if (a.refresh_token && a.expires_at && new Date(a.expires_at).getTime() - Date.now() < 7 * 864e5) {
      const t = await tokenCall({ grant_type: 'refresh_token', refresh_token: a.refresh_token });
      const patch = { access_token: t.access_token!, refresh_token: t.refresh_token || a.refresh_token, expires_at: t.expires_at || null };
      await db.save(store, patch); Object.assign(a, patch);
    }
    return a;
  };
  const locations = async (a: { access_token: string }) => {
    const out = await sq(a, 'GET', '/v2/locations') as { locations?: { id: string; name: string; status: string; business_name?: string; capabilities?: string[] }[] };
    return (out.locations || []).filter((l) => l.status === 'ACTIVE').map((l) => ({ id: l.id, name: l.name, business_name: l.business_name || null }));
  };
  const publicView = (a: Account | null) => a ? {
    linked: true, merchant_name: a.merchant_name, location_id: a.location_id, location_name: a.location_name,
    device: a.device_id ? { id: a.device_id, name: a.device_name } : null,
    pairing: a.device_code && !a.device_id ? { code: a.device_code, status: a.device_code_status, pair_by: a.pair_by } : null,
    connected_at: a.connected_at, connected_by: a.connected_by_name,
  } : { linked: false };

  // ---- Square sends the browser back here after its sign-in page
  if (req.method === 'GET') {
    const u = new URL(req.url), back = (q: string) => redirect(env.returnUrl + (env.returnUrl.includes('?') ? '&' : '?') + q);
    const state = u.searchParams.get('state') || '', code = u.searchParams.get('code');
    const st = state ? await db.takeState(state) : null;
    if (!st || Date.now() - new Date(st.created_at).getTime() > 3600e3) return back('square=error&msg=' + encodeURIComponent('That Square sign-in link expired. Start again from Settings > Square.'));
    if (!code) return back(`square=error&store=${encodeURIComponent(st.store_id)}&msg=` + encodeURIComponent(u.searchParams.get('error_description') || 'Square sign-in was canceled.'));
    try {
      const t = await tokenCall({ grant_type: 'authorization_code', code });
      const tok = { access_token: t.access_token! };
      let merchant: string | null = null;
      try { const m = await sq(tok, 'GET', `/v2/merchants/${t.merchant_id || 'me'}`) as { merchant?: { business_name?: string } }; merchant = (m.merchant && m.merchant.business_name) || null; } catch { /* name is optional */ }
      const locs = await locations(tok);
      const old = await db.get(st.store_id);
      const sameMerchant = old && old.merchant_id === (t.merchant_id || null);
      await db.save(st.store_id, {
        merchant_id: t.merchant_id || null, merchant_name: merchant, access_token: t.access_token!, refresh_token: t.refresh_token || null, expires_at: t.expires_at || null,
        location_id: sameMerchant && old!.location_id ? old!.location_id : (locs.length === 1 ? locs[0].id : null),
        location_name: sameMerchant && old!.location_id ? old!.location_name : (locs.length === 1 ? locs[0].name : null),
        device_id: sameMerchant ? old!.device_id : null, device_name: sameMerchant ? old!.device_name : null,
        device_code_id: sameMerchant ? old!.device_code_id : null, device_code: sameMerchant ? old!.device_code : null, device_code_status: sameMerchant ? old!.device_code_status : null,
        connected_at: new Date().toISOString(), connected_by_name: st.user_name,
      }, true);
      return back(`square=linked&store=${encodeURIComponent(st.store_id)}`);
    } catch (e) {
      return back(`square=error&store=${encodeURIComponent(st.store_id)}&msg=` + encodeURIComponent((e as Error).message));
    }
  }
  if (req.method !== 'POST') return json(405, { error: 'Use POST' });

  // ---- POS requests: signed-in user, checked by the database
  const auth = req.headers.get('Authorization');
  if (!auth) return json(401, { error: 'Sign in first' });
  let body: { action?: string; store?: string; location_id?: string; name?: string; amount?: number; reference?: string; note?: string; checkout_id?: string; from?: string; to?: string; tz?: string };
  try { body = await req.json(); } catch { return json(400, { error: 'Bad request' }); }
  const store = String(body.store || '');
  if (!store) return json(400, { error: 'Missing store' });
  const need = ({ link: 'owner', unlink: 'owner', locations: 'owner', set_location: 'owner', deposits: 'owner', pair: 'manage', pair_status: 'manage', test: 'manage' } as Record<string, string>)[body.action || ''] || 'sell';
  const chk = await doFetch(`${env.url}/rest/v1/rpc/pos_square_check`, {
    method: 'POST', headers: { apikey: req.headers.get('apikey') || env.key, Authorization: auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_store: store, p_need: need }),
  });
  const who = await chk.json().catch(() => ({})) as { ok?: boolean; name?: string; message?: string };
  if (!chk.ok || !who.ok) return json(403, { error: who.message || 'Not allowed' });

  try {
    switch (body.action) {
      case 'status': return json(200, publicView(await db.get(store)));

      case 'link': {
        const state = rnd();
        await db.putState(state, store, who.name || '');
        const url = `${SQ}/oauth2/authorize?client_id=${encodeURIComponent(env.appId)}&scope=${SCOPES.join('+')}&session=false&state=${state}`;
        return json(200, { url });
      }

      case 'unlink': {
        const a = await db.get(store);
        if (a) {
          await doFetch(`${SQ}/oauth2/revoke`, { method: 'POST', headers: { Authorization: `Client ${env.appSecret}`, 'Square-Version': SQ_VERSION, 'Content-Type': 'application/json' },
            body: JSON.stringify({ client_id: env.appId, access_token: a.access_token }) }).catch(() => null);
          await db.remove(store);
        }
        return json(200, { linked: false });
      }

      case 'locations': return json(200, { locations: await locations(await account(store)) });

      case 'set_location': {
        const a = await account(store), l = (await locations(a)).find((x) => x.id === body.location_id);
        if (!l) return json(400, { error: 'That Square location was not found' });
        await db.save(store, { location_id: l.id, location_name: l.name, device_id: null, device_name: null, device_code_id: null, device_code: null, device_code_status: null });
        return json(200, publicView(await db.get(store)));
      }

      // a code to type on the Square Terminal (Sign in > Use a device code)
      case 'pair': {
        const a = await account(store);
        if (!a.location_id) return json(400, { error: 'Pick the Square location first' });
        const out = await sq(a, 'POST', '/v2/devices/codes', { idempotency_key: crypto.randomUUID(),
          device_code: { name: String(body.name || 'ShipDesk ' + store).slice(0, 60), location_id: a.location_id, product_type: 'TERMINAL_API' } }) as
          { device_code: { id: string; code: string; status: string; pair_by?: string; name?: string } };
        const dc = out.device_code;
        await db.save(store, { device_code_id: dc.id, device_code: dc.code, device_code_status: dc.status, pair_by: dc.pair_by || null, device_id: null, device_name: null });
        return json(200, publicView(await db.get(store)));
      }

      case 'pair_status': {
        const a = await account(store);
        if (a.device_code_id && !a.device_id) {
          const out = await sq(a, 'GET', `/v2/devices/codes/${a.device_code_id}`) as { device_code: { status: string; device_id?: string; name?: string } };
          const dc = out.device_code;
          if (dc.status === 'PAIRED' && dc.device_id) await db.save(store, { device_id: dc.device_id, device_name: dc.name || 'Square Terminal', device_code_status: 'PAIRED' });
          else await db.save(store, { device_code_status: dc.status });
        }
        return json(200, publicView(await db.get(store)));
      }

      // send an amount to the Terminal; the POS then asks for its status until it's paid or canceled
      case 'charge': case 'test': {
        const a = await account(store);
        if (!a.device_id) return json(400, { error: 'No Square Terminal is paired for this store yet' });
        const cents = body.action === 'test' ? 100 : Math.round(Number(body.amount));
        if (!Number.isInteger(cents)) return json(400, { error: 'Bad amount' });
        if (cents <= 0) return json(400, { error: 'The Terminal takes payments only. Refund card payments in the Square Dashboard.' });
        const out = await sq(a, 'POST', '/v2/terminals/checkouts', { idempotency_key: crypto.randomUUID(), checkout: {
          amount_money: { amount: cents, currency: 'USD' }, device_options: { device_id: a.device_id, skip_receipt_screen: true },
          reference_id: String(body.reference || (body.action === 'test' ? 'ShipDesk test' : 'ShipDesk')).slice(0, 40),
          note: String(body.note || (body.action === 'test' ? 'ShipDesk test charge' : 'ShipDesk sale')).slice(0, 250) } }) as { checkout: { id: string; status: string } };
        return json(200, { checkout_id: out.checkout.id, status: out.checkout.status, amount: cents });
      }

      case 'checkout': {
        const a = await account(store);
        const out = await sq(a, 'GET', `/v2/terminals/checkouts/${encodeURIComponent(String(body.checkout_id || ''))}`) as
          { checkout: { id: string; status: string; amount_money: { amount: number }; payment_ids?: string[]; cancel_reason?: string; device_options?: { device_id?: string } } };
        const c = out.checkout;
        if (c.device_options && c.device_options.device_id && c.device_options.device_id !== a.device_id) return json(400, { error: 'That checkout is for another Terminal' });
        const res: Record<string, unknown> = { checkout_id: c.id, status: c.status, amount: c.amount_money.amount, cancel_reason: c.cancel_reason || null };
        if (c.status === 'COMPLETED' && c.payment_ids && c.payment_ids.length) {
          const p = await sq(a, 'GET', `/v2/payments/${c.payment_ids[0]}`) as { payment: { id: string; status: string; amount_money: { amount: number }; card_details?: { card?: { last_4?: string; card_brand?: string } } } };
          const card = (p.payment.card_details && p.payment.card_details.card) || {};
          Object.assign(res, { payment_id: p.payment.id, payment_status: p.payment.status, last_4: card.last_4 || null, brand: card.card_brand || null, paid: p.payment.amount_money.amount });
        }
        return json(200, res);
      }

      case 'cancel': {
        const a = await account(store);
        const out = await sq(a, 'POST', `/v2/terminals/checkouts/${encodeURIComponent(String(body.checkout_id || ''))}/cancel`) as { checkout: { status: string } };
        return json(200, { status: out.checkout.status });
      }

      // card sales, refunds and Square's fees by day, and the deposits (payouts) Square sent to the bank
      case 'deposits': {
        const a = await account(store);
        if (!a.location_id) throw new Error('Pick the Square location for this store in Settings > Square.');
        const day = /^\d{4}-\d{2}-\d{2}$/;
        if (!day.test(String(body.from)) || !day.test(String(body.to))) throw new Error('Pick a start and end date');
        const tz = String(body.tz || 'America/Denver');
        const next = new Date(Date.parse(String(body.to) + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10);
        const begin = zonedStart(String(body.from), tz), end = zonedStart(next, tz);
        type Money = { amount?: number };
        const days: Record<string, { day: string; count: number; gross: number; refunds: number; fees: number }> = {};
        let cursor = '', pages = 0;
        do {
          const q = new URLSearchParams({ begin_time: begin, end_time: end, location_id: a.location_id, limit: '100', sort_order: 'ASC' });
          if (cursor) q.set('cursor', cursor);
          const out = await sq(a, 'GET', '/v2/payments?' + q.toString()) as { payments?: { created_at: string; status: string; amount_money?: Money; refunded_money?: Money; processing_fee?: { amount_money?: Money }[] }[]; cursor?: string };
          for (const p of out.payments || []) {
            if (p.status !== 'COMPLETED') continue;
            const k = localDay(p.created_at, tz), x = days[k] || (days[k] = { day: k, count: 0, gross: 0, refunds: 0, fees: 0 });
            x.count++; x.gross += Number(p.amount_money?.amount || 0); x.refunds += Number(p.refunded_money?.amount || 0);
            x.fees += (p.processing_fee || []).reduce((n, f) => n + Number(f.amount_money?.amount || 0), 0);
          }
          cursor = out.cursor || ''; pages++;
        } while (cursor && pages < 30);
        let payouts: { id: string; arrival_date: string | null; status: string; amount: number }[] | null = [], payouts_error: string | null = null;
        try {
          let pc = '', pp = 0;
          do {
            const q = new URLSearchParams({ location_id: a.location_id, begin_time: begin, end_time: zonedStart(new Date(Date.parse(next + 'T12:00:00Z') + 7 * 864e5).toISOString().slice(0, 10), tz), limit: '100' });
            if (pc) q.set('cursor', pc);
            const out = await sq(a, 'GET', '/v2/payouts?' + q.toString()) as { payouts?: { id: string; arrival_date?: string; status: string; amount_money?: Money }[]; cursor?: string };
            for (const p of out.payouts || []) payouts!.push({ id: p.id, arrival_date: p.arrival_date || null, status: p.status, amount: Number(p.amount_money?.amount || 0) });
            pc = out.cursor || ''; pp++;
          } while (pc && pp < 10);
        } catch (e) {
          payouts = null;
          payouts_error = /scope|permission|forbidden|not authorized|insufficient/i.test((e as Error).message)
            ? 'To see deposits, link Square again for this store in Settings > Square (it now asks to read deposits too).'
            : (e as Error).message;
        }
        return json(200, { days: Object.values(days).sort((x, y) => x.day.localeCompare(y.day)), payouts, payouts_error, location_name: a.location_name });
      }

      default: return json(400, { error: 'Unknown action' });
    }
  } catch (e) {
    return json(400, { error: (e as Error).message });
  }
}

if (Deno.env.get('SHIPDESK_TEST') !== '1') {
  let serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  try { const k = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}'); if (k && k.default) serviceKey = k.default; } catch { /* legacy key */ }
  Deno.serve((req) => handle(req, {
    url: Deno.env.get('SUPABASE_URL') ?? '',
    key: Deno.env.get('SUPABASE_ANON_KEY') ?? '',
    serviceKey,
    appId: Deno.env.get('SQUARE_APPLICATION_ID') ?? '',
    appSecret: Deno.env.get('SQUARE_APPLICATION_SECRET') ?? '',
    returnUrl: Deno.env.get('SQUARE_RETURN_URL') ?? 'https://shipdesk.expressparcelgroup.com/counter.html',
  }));
}
