// ShipDesk: dhl-sheet (Supabase Edge Function)
// Reads DHL's restricted & prohibited commodities sheet live, for the Can I Ship? tab.
// The owner connects a Google account that DHL shared the sheet with, once (Connect Google). After that,
// each search asks the sheet for that destination's rows at that moment.
// Secrets: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET (Google Cloud OAuth client, type Web application,
// redirect URI = this function's URL). Optional DHL_SHEET_ID, DHL_SHEET_GID, SHIPDESK_RETURN_URL.
// SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.
// Verify JWT must be OFF: Google sends the browser back here. Every POST checks the ShipDesk login itself.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
const SCOPES = 'openid email https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/spreadsheets.readonly';

export type Env = { url: string; anon: string; service: string; clientId: string; clientSecret: string; sheetId: string; gid: string; returnUrl: string };
type Row = { item: string; category: string; global: boolean; origin: string; footnote: string | null; remark: string | null };

// the sheet's query answers as CSV (the JSON form needs a different kind of access); cells can hold line breaks
export function parseCsv(s: string): string[][] {
  const rows: string[][] = []; let row: string[] = [], f = '', q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '"') { if (s[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true; else if (c === ',') { row.push(f); f = ''; } else if (c === '\n') { row.push(f); rows.push(row); row = []; f = ''; } else if (c !== '\r') f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows;
}
const clean = (s: string | undefined) => { const t = String(s ?? '').trim(); return !t || t === '-' ? null : t; };

export async function handle(req: Request, env: Env, doFetch: typeof fetch = fetch): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  const fnUrl = env.url + '/functions/v1/dhl-sheet';
  const db = (path: string, init: RequestInit = {}) => doFetch(`${env.url}/rest/v1/${path}`, {
    ...init, headers: { apikey: env.service, Authorization: `Bearer ${env.service}`, 'Content-Type': 'application/json', Prefer: 'return=representation', ...(init.headers || {}) },
  });
  const getLink = async () => { const r = await db('dhl_google?id=eq.1&select=*'); if (!r.ok) throw new Error('Run 51_dhl_sheet_live.sql in Supabase first'); const a = await r.json(); return a[0] || null; };
  const saveLink = (o: Record<string, unknown>) => db('dhl_google?on_conflict=id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify({ id: 1, ...o }) });
  const back = (q: string) => Response.redirect(env.returnUrl + (env.returnUrl.includes('?') ? '&' : '?') + q, 302);

  // ---- Google sends the browser back here after the owner allows access ----
  if (req.method === 'GET') {
    const u = new URL(req.url), code = u.searchParams.get('code'), state = u.searchParams.get('state') || '', err = u.searchParams.get('error');
    if (err) return back('google=error&msg=' + encodeURIComponent(err === 'access_denied' ? 'Google access was not allowed' : err));
    if (!code || !state) return back('google=error&msg=' + encodeURIComponent('Missing code'));
    const sr = await db(`dhl_google_oauth?state=eq.${encodeURIComponent(state)}&select=*`);
    const st = sr.ok ? (await sr.json())[0] : null;
    if (!st || Date.now() - new Date(st.created_at).getTime() > 15 * 60 * 1000) return back('google=error&msg=' + encodeURIComponent('That sign-in expired. Try Connect Google again.'));
    await db(`dhl_google_oauth?state=eq.${encodeURIComponent(state)}`, { method: 'DELETE' });
    const tr = await doFetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: env.clientId, client_secret: env.clientSecret, redirect_uri: fnUrl, grant_type: 'authorization_code' }) });
    const t = await tr.json().catch(() => ({}));
    if (!tr.ok || !t.refresh_token) return back('google=error&msg=' + encodeURIComponent(t.error_description || t.error || 'Google did not give ShipDesk access. Try again.'));
    let email = '';
    try { email = JSON.parse(atob(String(t.id_token).split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).email || ''; } catch { email = ''; }
    await saveLink({ email, refresh_token: t.refresh_token, access_token: t.access_token, expires_at: new Date(Date.now() + (Number(t.expires_in) || 3600) * 1000).toISOString(),
      linked_at: new Date().toISOString(), linked_by: st.user_name, last_error: null, last_error_at: null });
    return back('google=linked');
  }
  if (req.method !== 'POST') return json(405, { error: 'Use POST' });

  // ---- who is asking (Verify JWT is off, so check the ShipDesk login here) ----
  const auth = req.headers.get('Authorization') || '';
  const ur = auth ? await doFetch(`${env.url}/auth/v1/user`, { headers: { apikey: env.anon, Authorization: auth } }) : null;
  const user = ur && ur.ok ? await ur.json() : null;
  if (!user || !user.id) return json(401, { error: 'Sign in to ShipDesk first' });
  const pr = await db(`profiles?id=eq.${user.id}&select=role,first_name,last_name`);
  const prof = pr.ok ? (await pr.json())[0] : null;
  if (!prof) return json(403, { error: 'No ShipDesk profile for this login' });
  const isOwner = prof.role === 'owner', myName = [prof.first_name, prof.last_name].filter(Boolean).join(' ') || user.email;
  let body: { action?: string; country?: string } = {};
  try { body = await req.json(); } catch { body = {}; }
  if (!env.clientId || !env.clientSecret) return json(200, { linked: false, configured: false, error: 'Google isn’t set up in Supabase yet (GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET).' });

  let link;
  try { link = await getLink(); } catch (e) { return json(500, { error: (e as Error).message }); }

  if (body.action === 'status') {
    return json(200, { configured: true, linked: !!(link && link.refresh_token), email: link?.email || null, linked_at: link?.linked_at || null, linked_by: link?.linked_by || null,
      last_ok_at: link?.last_ok_at || null, last_error: link?.last_error || null, last_error_at: link?.last_error_at || null });
  }
  if (body.action === 'link') {
    if (!isOwner) return json(403, { error: 'Only owners can connect Google' });
    const state = crypto.randomUUID();
    await db('dhl_google_oauth', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ state, user_name: myName }) });
    const q = new URLSearchParams({ client_id: env.clientId, redirect_uri: fnUrl, response_type: 'code', scope: SCOPES, access_type: 'offline', prompt: 'consent select_account', include_granted_scopes: 'true', state });
    return json(200, { url: 'https://accounts.google.com/o/oauth2/v2/auth?' + q.toString() });
  }
  if (body.action === 'unlink') {
    if (!isOwner) return json(403, { error: 'Only owners can disconnect Google' });
    if (link?.refresh_token) { try { await doFetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(link.refresh_token), { method: 'POST' }); } catch { /* already gone */ } }
    await db('dhl_google?id=eq.1', { method: 'DELETE' });
    return json(200, { ok: true });
  }

  if (body.action === 'country' || body.action === 'countries') {
    if (!link || !link.refresh_token) return json(200, { live: false, error: 'Google isn’t connected' });
    // a fresh access token when the saved one is within 2 minutes of expiring
    let token = link.access_token as string;
    if (!token || !link.expires_at || new Date(link.expires_at).getTime() - Date.now() < 120000) {
      const tr = await doFetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: env.clientId, client_secret: env.clientSecret, refresh_token: link.refresh_token, grant_type: 'refresh_token' }) });
      const t = await tr.json().catch(() => ({}));
      if (!tr.ok || !t.access_token) {
        const msg = t.error === 'invalid_grant' ? 'Google permission was removed or expired. An owner needs to Connect Google again.' : 'Google refused: ' + (t.error_description || t.error || tr.status);
        await saveLink({ last_error: msg, last_error_at: new Date().toISOString() });
        return json(200, { live: false, error: msg });
      }
      token = t.access_token;
      await saveLink({ access_token: token, expires_at: new Date(Date.now() + (Number(t.expires_in) || 3600) * 1000).toISOString() });
    }
    const gv = async (tq: string) => {
      const u = `https://docs.google.com/spreadsheets/d/${env.sheetId}/gviz/tq?gid=${env.gid}&headers=0&tqx=out:csv&tq=${encodeURIComponent(tq)}`;
      const r = await doFetch(u, { headers: { Authorization: `Bearer ${token}` } });
      const text = await r.text();
      if (!r.ok || /^\s*<(!doctype|html)/i.test(text)) throw new Error(r.status === 401 || r.status === 403 || /<html/i.test(text) ? 'Google says this account can’t open DHL’s sheet' : `Google error ${r.status}`);
      if (/google\.visualization\.Query\.setResponse/.test(text)) throw new Error(/access_denied/.test(text) ? 'Google says this account can’t open DHL’s sheet' : 'Google error');
      return parseCsv(text);
    };
    try {
      if (body.action === 'countries') {
        const rows = await gv("select A, count(C) where A is not null and A <> 'Destination Country Name' group by A");
        const list = rows.map((r) => String(r[0] || '').trim().toUpperCase()).filter((c) => c && c.length > 1 && c !== 'DESTINATION COUNTRY NAME' && !/^[A-Z]{3}-\d{2}$/.test(c));
        await saveLink({ last_ok_at: new Date().toISOString(), last_error: null });
        return json(200, { live: true, countries: list });
      }
      const c = String(body.country || '').trim().toUpperCase();
      if (!c || c.length > 80 || c.includes('"')) return json(400, { error: 'Pick a country' });
      const [rows, head] = await Promise.all([
        gv(`select A, B, C, D, E, F, G where upper(A) = "${c}"`),
        gv('select A limit 1').catch(() => [] as string[][]),
      ]);
      const out: Row[] = rows.map((r) => ({ item: String(r[2] || '').trim(), category: String(r[1] || '').trim(), origin: String(r[3] || '').trim() || 'ALL COUNTRIES',
        global: String(r[4] || '').trim().toUpperCase() === 'Y', footnote: clean(r[5]), remark: clean(r[6]) }))
        .filter((x) => x.item && x.category && x.category !== 'Category');
      if (!out.length) return json(200, { live: false, error: `DHL’s sheet has no rows for ${c} right now` });
      await saveLink({ last_ok_at: new Date().toISOString(), last_error: null });
      return json(200, { live: true, country: c, title: clean(head[0] && head[0][0]), checked_at: new Date().toISOString(), rows: out });
    } catch (e) {
      const msg = (e as Error).message;
      await saveLink({ last_error: msg, last_error_at: new Date().toISOString() });
      return json(200, { live: false, error: msg });
    }
  }
  return json(400, { error: 'Unknown action' });
}

if (Deno.env.get('SHIPDESK_TEST') !== '1') {
  Deno.serve((req) => handle(req, {
    url: Deno.env.get('SUPABASE_URL') ?? '', anon: Deno.env.get('SUPABASE_ANON_KEY') ?? '', service: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    clientId: Deno.env.get('GOOGLE_CLIENT_ID') ?? '', clientSecret: Deno.env.get('GOOGLE_CLIENT_SECRET') ?? '',
    sheetId: Deno.env.get('DHL_SHEET_ID') ?? '1Y5xx3JdaMlmYTEi0PAGEorUML9anja-b', gid: Deno.env.get('DHL_SHEET_GID') ?? '1534093786',
    returnUrl: Deno.env.get('SHIPDESK_RETURN_URL') ?? 'https://shipdesk.expressparcelgroup.com/',
  }));
}
