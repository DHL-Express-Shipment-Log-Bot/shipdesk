// ShipDesk POS: send-receipt (Supabase Edge Function)
// Emails a sale's receipt through Resend, from the store's own address (Settings > Receipts).
// Secret needed: RESEND_API_KEY (Edge Functions > Secrets). Called by the POS with the signed-in user's login,
// so a user can only email receipts for tickets at stores they can see.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

type Line = { description: string; qty: number; unit_price: number; discount: number; discount_label: string | null; net: number; return_reason: string | null };
type Payment = { method: string; amount: number; tendered: number | null; change: number | null; reference: string | null };
export type Receipt = {
  id: number; number: number; store_id: string; completed_at: string; timezone: string;
  store_name: string; store_address: string | null; from_email: string | null; from_name: string | null; reply_to: string | null;
  cashier: string; customer_name: string | null; customer_email: string | null;
  subtotal: number; discount_total: number; tax_rate: number; tax_total: number; total: number;
  tax_exempt: boolean; lines: Line[]; payments: Payment[];
};

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}
function esc(v: unknown) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}
export function money(n: number | string | null | undefined) {
  const v = Number(n ?? 0);
  return (v < 0 ? '-$' : '$') + Math.abs(v).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
function method(p: Payment) {
  return p.method === 'cash' ? 'Cash' : p.method === 'card' ? 'Card' + (p.reference ? ' ending ' + p.reference : '') : 'Other';
}
function when(r: Receipt) {
  try {
    return new Date(r.completed_at).toLocaleString('en-US', { timeZone: r.timezone, month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  } catch { return new Date(r.completed_at).toUTCString(); }
}

export function buildEmail(r: Receipt) {
  const change = r.payments.reduce((a, p) => a + Number(p.change || 0), 0);
  const refund = Number(r.total) < 0;
  const row = (l: string, v: string, strong = false) =>
    `<tr><td style="padding:3px 0;color:${strong ? '#111' : '#444'};${strong ? 'font-weight:700;font-size:16px' : ''}">${l}</td><td style="padding:3px 0;text-align:right;${strong ? 'font-weight:700;font-size:16px' : ''}">${v}</td></tr>`;
  const lines = r.lines.map((l) => {
    const gross = Number(l.qty) * Number(l.unit_price);
    return `<tr><td style="padding:6px 0 0">${esc(l.description)}${Number(l.qty) < 0 ? ' <span style="color:#b91c1c">(return)</span>' : ''}<div style="color:#666;font-size:12px">${l.qty} × ${money(l.unit_price)}</div></td>` +
      `<td style="padding:6px 0 0;text-align:right;vertical-align:top">${money(gross)}</td></tr>` +
      (Number(l.discount) ? `<tr><td style="color:#666;font-size:12px">${esc(l.discount_label || 'Discount')}</td><td style="text-align:right;color:#666;font-size:12px">${money(-Number(l.discount))}</td></tr>` : '');
  }).join('');
  const pays = r.payments.map((p) => row(esc(method(p)), money(p.tendered ?? p.amount))).join('');
  const html = `<!doctype html><html><body style="margin:0;background:#f4f4f4;font-family:Arial,Helvetica,sans-serif;color:#111">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f4;padding:24px 0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#fff;border-radius:10px;overflow:hidden">
<tr><td style="background:#ffcc00;padding:18px 24px;font-size:18px;font-weight:700;color:#d40511">${esc(r.store_name)}</td></tr>
<tr><td style="padding:20px 24px">
<div style="font-size:15px">${r.customer_name ? 'Hi ' + esc(r.customer_name.split(' ')[0]) + ', thank' : 'Thank'} you for visiting us. Here is your ${refund ? 'refund ' : ''}receipt.</div>
<div style="color:#666;font-size:13px;margin-top:6px">Ticket ${esc(r.number)} · ${esc(when(r))}${r.cashier ? ' · ' + esc(r.cashier) : ''}</div>
${r.store_address ? `<div style="color:#666;font-size:13px">${esc(r.store_address)}</div>` : ''}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:16px;font-size:14px;border-top:1px solid #eee">${lines}</table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:12px;font-size:14px;border-top:1px solid #eee;padding-top:8px">
${row('Subtotal', money(Number(r.subtotal) + Number(r.discount_total)))}
${Number(r.discount_total) ? row('Discounts', money(-Number(r.discount_total))) : ''}
${row(r.tax_exempt ? 'Tax (exempt)' : 'Tax ' + Number(r.tax_rate) + '%', money(r.tax_total))}
${row(refund ? 'Refund total' : 'Total', money(Math.abs(Number(r.total))), true)}
</table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:12px;font-size:14px;border-top:1px solid #eee;padding-top:8px">
${pays}${change ? row('Change', money(change)) : ''}
</table>
<div style="color:#666;font-size:12px;margin-top:20px">Questions about this receipt? Just reply to this email.</div>
</td></tr></table></td></tr></table></body></html>`;

  const text = [
    r.store_name, r.store_address || '', `Ticket ${r.number} · ${when(r)}`, '',
    ...r.lines.flatMap((l) => [`${l.description}${Number(l.qty) < 0 ? ' (return)' : ''}`, `  ${l.qty} x ${money(l.unit_price)}  ${money(Number(l.qty) * Number(l.unit_price))}`,
      ...(Number(l.discount) ? [`  ${l.discount_label || 'Discount'}  ${money(-Number(l.discount))}`] : [])]),
    '', `Subtotal  ${money(Number(r.subtotal) + Number(r.discount_total))}`,
    ...(Number(r.discount_total) ? [`Discounts  ${money(-Number(r.discount_total))}`] : []),
    `${r.tax_exempt ? 'Tax (exempt)' : 'Tax ' + Number(r.tax_rate) + '%'}  ${money(r.tax_total)}`,
    `${refund ? 'Refund total' : 'Total'}  ${money(Math.abs(Number(r.total)))}`,
    ...r.payments.map((p) => `${method(p)}  ${money(p.tendered ?? p.amount)}`),
    ...(change ? [`Change  ${money(change)}`] : []), '', 'Thank you!',
  ].filter((x, i, a) => !(x === '' && a[i - 1] === '')).join('\n');

  const subject = `${refund ? 'Your refund receipt' : 'Your receipt'} from ${r.from_name || r.store_name} · Ticket ${r.number}`;
  return { html, text, subject };
}

export async function handle(req: Request, env: { url: string; key: string; resendKey: string }, doFetch: typeof fetch = fetch): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json(405, { error: 'Use POST' });
  const auth = req.headers.get('Authorization');
  if (!auth) return json(401, { error: 'Sign in first' });
  if (!env.resendKey) return json(500, { error: 'Email is not set up yet: add the RESEND_API_KEY secret in Supabase.' });
  let body: { ticket_id?: number; to?: string };
  try { body = await req.json(); } catch { return json(400, { error: 'Bad request' }); }
  if (!body.ticket_id) return json(400, { error: 'Missing ticket' });

  const apikey = req.headers.get('apikey') || env.key;
  const rpc = (fn: string, args: unknown) => doFetch(`${env.url}/rest/v1/rpc/${fn}`, {
    method: 'POST', headers: { apikey, Authorization: auth, 'Content-Type': 'application/json' }, body: JSON.stringify(args),
  });

  const res = await rpc('pos_receipt_data', { p_ticket: body.ticket_id });
  if (!res.ok) return json(res.status === 401 ? 401 : 404, { error: 'Ticket not found, or you can’t see it' });
  const r = await res.json() as Receipt;

  const to = String(body.to || r.customer_email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(to)) return json(400, { error: 'No valid customer email for this sale' });
  if (!r.from_email || !EMAIL_RE.test(r.from_email)) return json(400, { error: 'This store has no sender email. Set it in Settings > Receipts.' });

  const { html, text, subject } = buildEmail(r);
  const fromName = (r.from_name || r.store_name || '').replace(/[<>"]/g, '');
  const send = await doFetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.resendKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: `${fromName} <${r.from_email}>`, to: [to], reply_to: r.reply_to || r.from_email, subject, html, text }),
  });
  const out = await send.json().catch(() => ({}));
  if (!send.ok) {
    const msg = (out && (out.message || out.error)) || `Resend error ${send.status}`;
    await rpc('pos_mark_receipt', { p_ticket: r.id, p_to: to, p_ok: false, p_error: String(msg) });
    return json(502, { error: 'Email not sent: ' + msg });
  }
  await rpc('pos_mark_receipt', { p_ticket: r.id, p_to: to, p_ok: true, p_error: null });
  return json(200, { ok: true, id: out.id, to });
}

if (Deno.env.get('SHIPDESK_TEST') !== '1') {
  Deno.serve((req) => handle(req, {
    url: Deno.env.get('SUPABASE_URL') ?? '',
    key: Deno.env.get('SUPABASE_ANON_KEY') ?? '',
    resendKey: Deno.env.get('RESEND_API_KEY') ?? '',
  }));
}
