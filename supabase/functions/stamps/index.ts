// ShipDesk POS: stamps (Supabase Edge Function)
// Links each store's own Stamps.com account (Stamps.com sign-in page, OAuth) and buys USPS labels at the Counter:
// live rates, buy a label (ZPL for the Zebra, or PDF), void, reprint, postage balance.
// Secrets (Edge Functions > Secrets): STAMPS_CLIENT_ID, STAMPS_CLIENT_SECRET, and STAMPS_ENV = staging (test labels, play money)
// or production (real postage). "Enforce JWT verification" must be OFF: Stamps.com sends the browser back here after its
// sign-in page. Every other request needs a signed-in POS user, checked against the database.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};
const HOSTS = {
  staging: { signin: 'https://signin.testing.stampsendicia.com', api: 'https://api.testing.stampsendicia.com/sera' },
  production: { signin: 'https://signin.stampsendicia.com', api: 'https://api.stampsendicia.com/sera' },
};
export const SERVICES: Record<string, string> = {
  usps_ground_advantage: 'USPS Ground Advantage', usps_priority_mail: 'USPS Priority Mail', usps_priority_mail_express: 'USPS Priority Mail Express',
  usps_first_class_mail: 'USPS First-Class Mail', usps_media_mail: 'USPS Media Mail', usps_parcel_select: 'USPS Parcel Select',
  usps_first_class_mail_international: 'USPS First-Class Mail International', usps_priority_mail_international: 'USPS Priority Mail International',
  usps_priority_mail_express_international: 'USPS Priority Mail Express International',
};
const PACKAGING = ['package', 'large_envelope', 'usps_small_flat_rate_box', 'usps_medium_flat_rate_box', 'usps_large_flat_rate_box', 'usps_flat_rate_envelope',
  'usps_padded_flat_rate_envelope', 'usps_legal_flat_rate_envelope', 'usps_regional_rate_box_a', 'usps_regional_rate_box_b'];
const CONFIRM = ['none', 'tracking', 'signature', 'adult_signature'];

export type Env = { url: string; key: string; serviceKey: string; clientId: string; clientSecret: string; env: 'staging' | 'production'; returnUrl: string; fnUrl: string };
type Account = { store_id: string; env: string; access_token: string; refresh_token: string | null; expires_at: string | null; connected_at: string; connected_by_name: string | null };
type Addr = { name?: string; company_name?: string; address_line1?: string; address_line2?: string; city?: string; state_province?: string; postal_code?: string; country_code?: string; phone?: string; email?: string; residential_indicator?: string };

function json(status: number, body: unknown) { return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } }); }
function redirect(to: string) { return new Response(null, { status: 302, headers: { Location: to } }); }
function rnd(n = 24) { const b = new Uint8Array(n); crypto.getRandomValues(b); return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(''); }
export const priceFor = (cost: number, pct: number) => Math.round(cost * (100 + pct)) / 100;

// what the POS sends -> what Stamps.com expects
export function cleanAddr(a: Record<string, unknown> | undefined, needPhone = false): Addr {
  const s = (k: string, n = 60) => String((a && a[k]) ?? '').trim().slice(0, n);
  const out: Addr = { name: s('name'), company_name: s('company') || undefined, address_line1: s('address1'), address_line2: s('address2') || undefined,
    city: s('city', 40), state_province: s('state', 30).toUpperCase(), postal_code: s('zip', 12), country_code: (s('country', 2) || 'US').toUpperCase(),
    phone: s('phone', 20).replace(/[^\d+]/g, '') || undefined, email: s('email', 80) || undefined, residential_indicator: a && a.residential === false ? 'no' : a && a.residential === true ? 'yes' : 'unknown' };
  if (!out.name && !out.company_name) throw new Error('Enter a name for the address');
  if (!out.address_line1 || !out.city || !out.postal_code) throw new Error('Enter the street, city and ZIP code');
  if (out.country_code === 'US' && !/^[A-Z]{2}$/.test(out.state_province || '')) throw new Error('Enter the 2-letter state');
  if (needPhone && !out.phone) throw new Error('Enter a phone number');
  return out;
}
export function shipmentBody(b: Record<string, unknown>) {
  const p = (b.package || {}) as Record<string, unknown>;
  const lb = Number(p.lb || 0), oz = Number(p.oz || 0), weight = Math.round((lb * 16 + oz) * 10) / 10;
  if (!(weight > 0)) throw new Error('Enter the weight');
  if (weight > 70 * 16) throw new Error('USPS takes packages up to 70 lb');
  const packaging = PACKAGING.includes(String(p.packaging || 'package')) ? String(p.packaging || 'package') : 'package';
  const dims = ['length', 'width', 'height'].map((k) => Number(p[k] || 0));
  const pkg: Record<string, unknown> = { packaging_type: packaging, weight, weight_unit: 'ounce' };
  if (dims.every((d) => d > 0)) Object.assign(pkg, { length: dims[0], width: dims[1], height: dims[2], dimension_unit: 'inch' });
  const confirm = CONFIRM.includes(String(b.confirmation || 'tracking')) ? String(b.confirmation || 'tracking') : 'tracking';
  const insured = Math.round(Number(b.insured_value || 0) * 100) / 100;
  const to = cleanAddr(b.to as Record<string, unknown>), from = cleanAddr(b.from as Record<string, unknown>);
  const body: Record<string, unknown> = { from_address: from, to_address: to, package: pkg, delivery_confirmation_type: confirm,
    ship_date: String(b.ship_date || new Date().toISOString().slice(0, 10)) };
  if (insured > 0) body.insurance = { insurance_provider: 'stamps_com', insured_value: { amount: insured, currency: 'usd' } };
  if (to.country_code !== 'US') throw new Error('International labels need a customs form, which the Counter does not do yet. Use Stamps.com for this one.');
  return body;
}
const money = (x: unknown) => Math.round(Number(((x || {}) as { total_amount?: number }).total_amount || 0) * 100) / 100;

export async function handle(req: Request, env: Env, doFetch: typeof fetch = fetch): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (!env.clientId) return json(500, { error: 'Stamps.com is not set up yet: add the STAMPS_CLIENT_ID and STAMPS_CLIENT_SECRET secrets in Supabase.' });
  if (!env.serviceKey) return json(500, { error: 'The function has no Supabase secret key.' });
  const H = HOSTS[env.env] || HOSTS.staging;

  // ---- database with the project's secret key (the Stamps.com sign-in table is closed to everyone else)
  const adminHeaders = (extra: Record<string, string> = {}) => ({ apikey: env.serviceKey, ...(env.serviceKey.startsWith('ey') ? { Authorization: `Bearer ${env.serviceKey}` } : {}), 'Content-Type': 'application/json', ...extra });
  const rest = async (path: string, init: RequestInit = {}) => {
    const r = await doFetch(`${env.url}/rest/v1/${path}`, { ...init, headers: adminHeaders((init.headers || {}) as Record<string, string>) });
    if (!r.ok) { const t = await r.text(); throw new Error(/relation .* does not exist|Could not find the table/i.test(t) ? 'Run 48_counter_usps_stamps.sql in Supabase first.' : 'Database: ' + t.slice(0, 200)); }
    return r;
  };
  const db = {
    async get(store: string): Promise<Account | null> { const rows = await (await rest(`pos_stamps_accounts?store_id=eq.${encodeURIComponent(store)}&select=*`)).json(); return rows[0] || null; },
    async save(store: string, patch: Partial<Account>) {
      await rest('pos_stamps_accounts?on_conflict=store_id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify({ store_id: store, ...patch, updated_at: new Date().toISOString() }) });
    },
    async remove(store: string) { await rest(`pos_stamps_accounts?store_id=eq.${encodeURIComponent(store)}`, { method: 'DELETE' }); },
    async putState(state: string, store: string, user: string) {
      await rest(`pos_stamps_oauth?created_at=lt.${encodeURIComponent(new Date(Date.now() - 3600e3).toISOString())}`, { method: 'DELETE' });
      await rest('pos_stamps_oauth', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ state, store_id: store, user_name: user }) });
    },
    async takeState(state: string): Promise<{ store_id: string; user_name: string | null; created_at: string } | null> {
      const r = await doFetch(`${env.url}/rest/v1/pos_stamps_oauth?state=eq.${encodeURIComponent(state)}&select=*`, { method: 'DELETE', headers: adminHeaders({ Prefer: 'return=representation' }) });
      if (!r.ok) return null; const rows = await r.json(); return rows[0] || null;
    },
    async settings(store: string): Promise<Record<string, unknown>> { const rows = await (await rest(`pos_store_settings?store_id=eq.${encodeURIComponent(store)}&select=settings`)).json(); return (rows[0] && rows[0].settings) || {}; },
    async shipment(id: number, store: string) { const rows = await (await rest(`pos_shipments?id=eq.${id}&store_id=eq.${encodeURIComponent(store)}&select=*`)).json(); return rows[0] || null; },
  };

  // ---- Stamps.com calls
  const tokenCall = async (body: Record<string, string>) => {
    const r = await doFetch(`${H.signin}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: env.clientId, ...(env.clientSecret ? { client_secret: env.clientSecret } : {}), ...body }) });
    const out = await r.json().catch(() => ({})) as { access_token?: string; refresh_token?: string; expires_in?: number | string; error_description?: string; error?: string };
    if (!r.ok || !out.access_token) throw new Error(out.error_description || out.error || `Stamps.com sign-in error ${r.status}`);
    return out;
  };
  const expiry = (s: unknown) => { const n = Number(s); return n > 0 ? new Date(Date.now() + n * 1000).toISOString() : null; };
  const account = async (store: string) => {
    const a = await db.get(store);
    if (!a) throw new Error('Stamps.com is not linked for this store yet. The owner links it in Settings > USPS.');
    if (a.env !== env.env) throw new Error(`This store was linked to the Stamps.com ${a.env} site. The owner links it again in Settings > USPS.`);
    if (a.refresh_token && (!a.expires_at || new Date(a.expires_at).getTime() - Date.now() < 5 * 60e3)) {
      const t = await tokenCall({ grant_type: 'refresh_token', refresh_token: a.refresh_token });
      const patch = { access_token: t.access_token!, refresh_token: t.refresh_token || a.refresh_token, expires_at: expiry(t.expires_in) };
      await db.save(store, patch); Object.assign(a, patch);
    }
    return a;
  };
  const sera = async (a: Account, method: string, path: string, body?: unknown, idem?: string) => {
    const r = await doFetch(`${H.api}${path}`, { method, headers: { Authorization: `Bearer ${a.access_token}`, 'Content-Type': 'application/json', Accept: 'application/json',
      ...(method === 'POST' || method === 'PUT' ? { 'Idempotency-Key': idem || crypto.randomUUID() } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await r.text(); let out: any = {}; try { out = text ? JSON.parse(text) : {}; } catch { out = { message: text }; }
    if (!r.ok) {
      const e = (Array.isArray(out.errors) && out.errors[0]) || out;
      const msg = e.error_message || e.message || e.detail || e.error_description || (typeof e.error === 'string' ? e.error : '') || `Stamps.com error ${r.status}`;
      throw new Error(r.status === 401 ? 'Stamps.com refused the link for this store. The owner links it again in Settings > USPS.' : String(msg));
    }
    return out;
  };

  // ---- Stamps.com sends the browser back here after its sign-in page
  if (req.method === 'GET') {
    const u = new URL(req.url), back = (q: string) => redirect(env.returnUrl + (env.returnUrl.includes('?') ? '&' : '?') + q);
    const state = u.searchParams.get('state') || '', code = u.searchParams.get('code');
    const st = state ? await db.takeState(state) : null;
    if (!st || Date.now() - new Date(st.created_at).getTime() > 3600e3) return back('stamps=error&msg=' + encodeURIComponent('That Stamps.com sign-in link expired. Start again from Settings > USPS.'));
    if (!code) return back(`stamps=error&store=${encodeURIComponent(st.store_id)}&msg=` + encodeURIComponent(u.searchParams.get('error_description') || 'Stamps.com sign-in was canceled.'));
    try {
      const t = await tokenCall({ grant_type: 'authorization_code', code, redirect_uri: env.fnUrl });
      await db.save(st.store_id, { env: env.env, access_token: t.access_token!, refresh_token: t.refresh_token || null, expires_at: expiry(t.expires_in), connected_at: new Date().toISOString(), connected_by_name: st.user_name });
      return back(`stamps=linked&store=${encodeURIComponent(st.store_id)}`);
    } catch (e) {
      return back(`stamps=error&store=${encodeURIComponent(st.store_id)}&msg=` + encodeURIComponent((e as Error).message));
    }
  }
  if (req.method !== 'POST') return json(405, { error: 'Use POST' });

  // ---- POS requests: signed-in user, checked by the database
  const auth = req.headers.get('Authorization');
  if (!auth) return json(401, { error: 'Sign in first' });
  let body: Record<string, any>;
  try { body = await req.json(); } catch { return json(400, { error: 'Bad request' }); }
  const store = String(body.store || '');
  if (!store) return json(400, { error: 'Missing store' });
  const need = ({ link: 'owner', unlink: 'owner', add_funds: 'owner', balance: 'manage' } as Record<string, string>)[body.action || ''] || 'sell';
  const chk = await doFetch(`${env.url}/rest/v1/rpc/pos_stamps_check`, {
    method: 'POST', headers: { apikey: req.headers.get('apikey') || env.key, Authorization: auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ p_store: store, p_need: need }),
  });
  const who = await chk.json().catch(() => ({})) as { ok?: boolean; name?: string; message?: string };
  if (!chk.ok || !who.ok) return json(403, { error: who.message || 'Not allowed' });

  try {
    switch (body.action) {
      case 'status': {
        const a = await db.get(store);
        return json(200, a ? { linked: true, env: a.env, site: env.env, connected_at: a.connected_at, connected_by: a.connected_by_name } : { linked: false, site: env.env });
      }
      case 'link': {
        const state = rnd();
        await db.putState(state, store, who.name || '');
        const q = new URLSearchParams({ response_type: 'code', client_id: env.clientId, redirect_uri: env.fnUrl, scope: 'offline_access', state });
        return json(200, { url: `${H.signin}/authorize?${q.toString()}` });
      }
      case 'unlink': await db.remove(store); return json(200, { linked: false });
      case 'balance': {
        const out = await sera(await account(store), 'GET', '/v1/balance');
        return json(200, { available: Number(out.amount_available || 0), max: out.max_balance_amount_allowed == null ? null : Number(out.max_balance_amount_allowed), site: env.env });
      }
      case 'add_funds': {
        const amt = Math.round(Number(body.amount) * 100) / 100;
        if (!(amt >= 10 && amt <= 5000)) return json(400, { error: 'Add between $10 and $5,000' });
        const out = await sera(await account(store), 'POST', '/v1/balance/add-funds', { amount: amt, currency: 'usd' }, String(body.idem || '') || undefined);
        return json(200, { available: Number((out && (out.amount_available ?? out.account_balance?.amount_available)) || 0) });
      }
      case 'rates': {
        const a = await account(store), s = await db.settings(store), pct = Number(s.usps_markup_pct ?? 0);
        const out = await sera(a, 'POST', '/v1/rates?carriers=usps', shipmentBody(body)) as any[];
        const rates = (Array.isArray(out) ? out : (out as { rates?: any[] }).rates || [])
          .filter((r) => String(r.service_type || '').startsWith('usps_') && r.service_type !== 'usps_pay_on_use_return')
          .map((r) => { const cost = money(r.shipment_cost); return { service_type: r.service_type, name: SERVICES[r.service_type] || r.service_type, packaging_type: r.packaging_type,
            days: r.estimated_delivery_days ?? null, date: r.estimated_delivery_date ?? null, guaranteed: !!r.is_guaranteed_service, cost, price: priceFor(cost, pct) }; })
          .sort((x, y) => x.cost - y.cost);
        return json(200, { rates, markup_pct: pct, site: env.env });
      }
      case 'buy': {
        const a = await account(store), s = await db.settings(store), pct = Number(s.usps_markup_pct ?? 0);
        const service = String(body.service_type || '');
        if (!SERVICES[service]) return json(400, { error: 'Pick a USPS service' });
        const fmt = body.format === 'pdf' ? 'pdf' : 'zpl';
        const sb = shipmentBody(body);
        const out = await sera(a, 'POST', '/v1/labels', { ...sb, service_type: service, label_options: { label_size: '4x6', label_format: fmt, label_output_type: 'base64' },
          references: { reference1: String(body.reference || 'ShipDesk').slice(0, 30) }, is_test_label: env.env === 'staging' }, String(body.idem || '') || undefined);
        const cost = money(out.shipment_cost), price = priceFor(cost, pct);
        const data = String((out.labels && out.labels[0] && (out.labels[0].href || out.labels[0].label_data || out.labels[0].data)) || '');
        const row = { store_id: store, carrier: 'usps', env: env.env, service_type: service, service_name: SERVICES[service], label_id: String(out.label_id || ''), tracking: String(out.tracking_number || ''),
          ship_from: sb.from_address, ship_to: sb.to_address, package: sb.package, options: { confirmation: sb.delivery_confirmation_type, insurance: sb.insurance || null },
          cost, price, markup_pct: pct, label_format: fmt, label_data: data.replace(/^data:[^,]*,/, ''), created_by_name: who.name || null };
        const saved = await (await rest('pos_shipments', { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify(row) })).json();
        return json(200, { id: saved[0].id, tracking: row.tracking, service_name: row.service_name, cost, price, markup_pct: pct, label_format: fmt, label_data: row.label_data,
          balance: out.account_balance ? Number(out.account_balance.amount_available) : null, site: env.env });
      }
      case 'reprint': {
        const sh = await db.shipment(Number(body.id), store);
        if (!sh) return json(404, { error: 'Label not found' });
        return json(200, { id: sh.id, tracking: sh.tracking, label_format: sh.label_format, label_data: sh.label_data });
      }
      case 'void': {
        const sh = await db.shipment(Number(body.id), store);
        if (!sh) return json(404, { error: 'Label not found' });
        if (sh.status === 'voided') return json(200, { status: 'voided' });
        try {
          await sera(await account(store), 'PUT', `/v1/labels/${encodeURIComponent(sh.label_id)}/void`);
          await rest(`pos_shipments?id=eq.${sh.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ status: 'voided', voided_at: new Date().toISOString(), voided_by_name: who.name || null, void_error: null }) });
          return json(200, { status: 'voided' });
        } catch (e) {
          await rest(`pos_shipments?id=eq.${sh.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ status: 'void_failed', void_error: (e as Error).message.slice(0, 300) }) });
          throw e;
        }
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
  const url = Deno.env.get('SUPABASE_URL') ?? '';
  Deno.serve((req) => handle(req, {
    url, key: Deno.env.get('SUPABASE_ANON_KEY') ?? '', serviceKey,
    clientId: Deno.env.get('STAMPS_CLIENT_ID') ?? '', clientSecret: Deno.env.get('STAMPS_CLIENT_SECRET') ?? '',
    env: (Deno.env.get('STAMPS_ENV') === 'production' ? 'production' : 'staging'),
    returnUrl: Deno.env.get('STAMPS_RETURN_URL') ?? 'https://shipdesk.expressparcelgroup.com/counter.html',
    fnUrl: url + '/functions/v1/stamps',
  }));
}
