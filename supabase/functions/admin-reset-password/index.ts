// admin-reset-password: Supabase Edge Function (Deno)
//
// Lets a signed-in ShipDesk OWNER set a new password for any user, or email that user a reset link.
// Keep "Verify JWT" ON. The owner check is done here too, using the caller's own login.
// Uses the service key that Supabase gives every Edge Function automatically (no new secret to add).

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const SITE = 'https://shipdesk.expressparcelgroup.com';
function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}

// deno-lint-ignore no-explicit-any
export async function handle(req: Request, env: { caller: any; admin: any; anon: any }): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json(405, { error: 'Use POST' });
  let b: { user_id?: string; new_password?: string; mode?: string };
  try { b = await req.json(); } catch { return json(400, { error: 'Bad request' }); }

  // 1. who is asking? must be an owner
  const { data: u } = await env.caller.auth.getUser();
  if (!u || !u.user) return json(401, { error: 'Sign in first' });
  const { data: prof } = await env.caller.from('profiles').select('role').eq('id', u.user.id).limit(1);
  if (!prof || !prof[0] || prof[0].role !== 'owner') return json(403, { error: 'Only an owner can reset passwords.' });

  const id = String(b.user_id || '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return json(400, { error: 'Missing user' });
  const { data: target, error: te } = await env.admin.auth.admin.getUserById(id);
  if (te || !target || !target.user) return json(404, { error: 'That user was not found.' });

  if (b.mode === 'email') {
    const email = target.user.email;
    if (!email) return json(400, { error: 'That user has no email address.' });
    const { error } = await env.anon.auth.resetPasswordForEmail(email, { redirectTo: SITE });
    return error ? json(502, { error: error.message }) : json(200, { ok: true, mode: 'email', email });
  }

  const pw = String(b.new_password || '');
  if (pw.length < 8) return json(400, { error: 'The password must be at least 8 characters.' });
  const { error } = await env.admin.auth.admin.updateUserById(id, { password: pw });
  return error ? json(502, { error: error.message }) : json(200, { ok: true, mode: 'set', email: target.user.email });
}

if (Deno.env.get('SHIPDESK_TEST') !== '1') {
  Deno.serve(async (req: Request) => {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
    const auth = req.headers.get('Authorization');
    if (!auth) return json(401, { error: 'Sign in first' });
    const { createClient } = await import('npm:@supabase/supabase-js@2');
    const url = Deno.env.get('SUPABASE_URL') ?? '';
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
    let secret = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    if (!secret) { try { secret = (JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') ?? '{}') as Record<string, string>).default ?? ''; } catch { /* none */ } }
    if (!secret) return json(500, { error: 'The service key is not available to this function.' });
    const opts = { auth: { persistSession: false, autoRefreshToken: false } };
    const caller = createClient(url, anonKey, { ...opts, global: { headers: { Authorization: auth } } });
    const admin = createClient(url, secret, opts);
    const anon = createClient(url, anonKey, opts);
    return handle(req, { caller, admin, anon });
  });
}
