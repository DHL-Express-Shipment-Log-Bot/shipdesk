// ShipDesk POS: send-receipt (Supabase Edge Function)
// Emails a sale's receipt, or a "package arrived" notice, through Resend from the store's own address (Settings > Receipts).
// Adds the store's Perks QR code, social links and message at the bottom (Settings > Receipts).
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
  return p.method === 'cash' ? 'Cash' : p.method === 'card' ? 'Card' + (p.reference ? ' ending ' + p.reference : '') : p.method === 'credit' ? 'Store credit' : 'Other';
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


// ---------------------------------------------------------------------------
// Receipt extras: Perks QR code (an inline PNG image), social links, a message
// ---------------------------------------------------------------------------
export type Extras = { perks_url: string | null; perks_text: string | null; facebook: string | null; instagram: string | null; tiktok: string | null; message: string | null;
  brand_color?: string | null; brand_header?: string | null; logo_url?: string | null; review_url?: string | null; review_text?: string | null };

// ---------- branding: a store's colors and logo (Settings > Branding); without them emails keep the DHL look ----------
const HEX = /^#[0-9a-f]{6}$/i;
const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const toHex = (a: number[]) => '#' + a.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
const lum = (h: string) => rgb(h).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
// a version of the color dark enough for white text (contrast 4.5:1 or better)
export function buttonColor(h: string) { let c = h; for (let i = 0; i < 20 && (1.05 / (lum(c) + 0.05)) < 4.5; i++) c = toHex(rgb(c).map((v) => v * 0.93)); return c; }
const tint = (h: string, t: number) => toHex(rgb(h).map((v) => v + (255 - v) * t));
export function brandHeader(html: string, x: Extras | null, hasLogo: boolean) {
  const color = x && x.brand_color && HEX.test(x.brand_color) ? x.brand_color : null;
  if (!color && !hasLogo) return html;
  return html.replace(/<tr><td style="background:#ffcc00;padding:18px 24px;font-size:18px;font-weight:700;color:#d40511">([\s\S]*?)<\/td><\/tr>/, (_m, name: string) => hasLogo
    ? `<tr><td align="center" style="background:#fcfcfa;padding:18px 24px;border-bottom:4px solid ${color || '#d40511'}"><img src="cid:store-logo" alt="${name}" width="240" style="display:block;border:0;width:240px;max-width:100%;height:auto"></td></tr>`
    : `<tr><td style="background:${color};padding:18px 24px;font-size:18px;font-weight:700;color:${lum(color!) > 0.42 ? '#1a1a1a' : '#ffffff'}">${name}</td></tr>`);
}
type Attachment = { filename: string; content: string; content_id?: string };

// Small QR code maker (byte mode, error correction M, versions 1-20). Returns { size, dark(x, y) }.
export function qrMatrix(text: string): { size: number; dark: (x: number, y: number) => boolean } {
  var ECC = [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26];
  var BLOCKS = [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16];
  var data = Array.from(new TextEncoder().encode(String(text)));
  function rawModules(v: any) { var r = (16 * v + 128) * v + 64; if (v >= 2) { var n = Math.floor(v / 7) + 2; r -= (25 * n - 10) * n - 55; if (v >= 7) r -= 36; } return r; }
  function dataCodewords(v: any) { return Math.floor(rawModules(v) / 8) - ECC[v] * BLOCKS[v]; }
  var ver = 1;
  for (; ver <= 20; ver++) if (4 + (ver < 10 ? 8 : 16) + 8 * data.length <= dataCodewords(ver) * 8) break;
  if (ver > 20) throw new Error('Text too long for a QR code');
  var size = ver * 4 + 17, mod: boolean[][] = [], fn: boolean[][] = [], i, j, x, y;
  for (y = 0; y < size; y++) { mod.push(new Array(size).fill(false)); fn.push(new Array(size).fill(false)); }
  function set(x: any, y: any, d: any) { mod[y][x] = d; fn[y][x] = true; }
  // timing, finders, alignment
  for (i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  [[3, 3], [size - 4, 3], [3, size - 4]].forEach(function (c: any) {
    for (var dy = -4; dy <= 4; dy++) for (var dx = -4; dx <= 4; dx++) {
      var xx = c[0] + dx, yy = c[1] + dy, d = Math.max(Math.abs(dx), Math.abs(dy));
      if (xx >= 0 && xx < size && yy >= 0 && yy < size) set(xx, yy, d !== 2 && d !== 4);
    }
  });
  var al: number[] = [];
  if (ver > 1) {
    var na = Math.floor(ver / 7) + 2, step = Math.ceil((ver * 4 + 4) / (na * 2 - 2)) * 2;
    al = [6]; for (var pos = size - 7; al.length < na; pos -= step) al.splice(1, 0, pos);
  }
  al.forEach(function (ay: any, a: any) { al.forEach(function (ax: any, b: any) {
    if ((a === 0 && b === 0) || (a === 0 && b === al.length - 1) || (a === al.length - 1 && b === 0)) return;
    for (var dy = -2; dy <= 2; dy++) for (var dx = -2; dx <= 2; dx++) set(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }); });
  function drawFormat(mask: any) {
    var d = (0 << 3) | mask, r = d; for (var k = 0; k < 10; k++) r = (r << 1) ^ ((r >>> 9) * 0x537);
    var bits = ((d << 10) | r) ^ 0x5412, bit = function (n: any) { return ((bits >>> n) & 1) !== 0; };
    for (var k2 = 0; k2 <= 5; k2++) set(8, k2, bit(k2));
    set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
    for (k2 = 9; k2 < 15; k2++) set(14 - k2, 8, bit(k2));
    for (k2 = 0; k2 < 8; k2++) set(size - 1 - k2, 8, bit(k2));
    for (k2 = 8; k2 < 15; k2++) set(8, size - 15 + k2, bit(k2));
    set(8, size - 8, true);
  }
  drawFormat(0);
  if (ver >= 7) {
    var r = ver; for (i = 0; i < 12; i++) r = (r << 1) ^ ((r >>> 11) * 0x1F25);
    var vb = (ver << 12) | r;
    for (i = 0; i < 18; i++) { var bt = ((vb >>> i) & 1) !== 0, a = size - 11 + i % 3, b = Math.floor(i / 3); set(a, b, bt); set(b, a, bt); }
  }
  // data bits
  var bb: number[] = [];
  function push(val: any, len: any) { for (var k = len - 1; k >= 0; k--) bb.push((val >>> k) & 1); }
  push(4, 4); push(data.length, ver < 10 ? 8 : 16); data.forEach(function (c: any) { push(c, 8); });
  var cap = dataCodewords(ver) * 8;
  push(0, Math.min(4, cap - bb.length)); push(0, (8 - bb.length % 8) % 8);
  for (var pad = 0xEC; bb.length < cap; pad ^= 0xEC ^ 0x11) push(pad, 8);
  var cw: number[] = []; for (i = 0; i < bb.length; i += 8) { var v8 = 0; for (j = 0; j < 8; j++) v8 = (v8 << 1) | bb[i + j]; cw.push(v8); }
  // Reed-Solomon
  function gmul(a: any, b: any) { var z = 0; for (var k = 7; k >= 0; k--) { z = (z << 1) ^ ((z >>> 7) * 0x11D); z ^= ((b >>> k) & 1) * a; } return z & 0xFF; }
  var deg = ECC[ver], div = new Array(deg).fill(0), root = 1; div[deg - 1] = 1;
  for (i = 0; i < deg; i++) { for (j = 0; j < deg; j++) { div[j] = gmul(div[j], root); if (j + 1 < deg) div[j] ^= div[j + 1]; } root = gmul(root, 2); }
  function rsRem(d: any) { var res: number[] = new Array(deg).fill(0); d.forEach(function (b: any) { var f = b ^ (res.shift() as number); res.push(0); for (var k = 0; k < deg; k++) res[k] ^= gmul(div[k], f); }); return res; }
  var nb = BLOCKS[ver], raw = Math.floor(rawModules(ver) / 8), nShort = nb - raw % nb, shortLen = Math.floor(raw / nb), blocks: number[][] = [], k3 = 0;
  for (i = 0; i < nb; i++) {
    var dat = cw.slice(k3, k3 + shortLen - deg + (i < nShort ? 0 : 1)); k3 += dat.length;
    var ecc = rsRem(dat); if (i < nShort) dat.push(0); blocks.push(dat.concat(ecc));
  }
  var all: number[] = [];
  for (i = 0; i < blocks[0].length; i++) for (j = 0; j < nb; j++) if (i !== shortLen - deg || j >= nShort) all.push(blocks[j][i]);
  var bi = 0;
  for (var right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (var vert = 0; vert < size; vert++) for (j = 0; j < 2; j++) {
      x = right - j; var up = ((right + 1) & 2) === 0; y = up ? size - 1 - vert : vert;
      if (!fn[y][x] && bi < all.length * 8) { mod[y][x] = ((all[bi >>> 3] >>> (7 - (bi & 7))) & 1) !== 0; bi++; }
    }
  }
  // pick the mask with the lowest penalty
  var MASKS = [function (x: any, y: any) { return (x + y) % 2 === 0; }, function (x: any, y: any) { return y % 2 === 0; }, function (x: any) { return x % 3 === 0; }, function (x: any, y: any) { return (x + y) % 3 === 0; },
    function (x: any, y: any) { return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; }, function (x: any, y: any) { return x * y % 2 + x * y % 3 === 0; },
    function (x: any, y: any) { return (x * y % 2 + x * y % 3) % 2 === 0; }, function (x: any, y: any) { return ((x + y) % 2 + x * y % 3) % 2 === 0; }];
  function applyMask(m: any) { for (var yy = 0; yy < size; yy++) for (var xx = 0; xx < size; xx++) if (!fn[yy][xx] && MASKS[m](xx, yy)) mod[yy][xx] = !mod[yy][xx]; }
  function penalty() {
    var p = 0, dark = 0, yy, xx;
    for (yy = 0; yy < size; yy++) { var run = 1; for (xx = 1; xx < size; xx++) { if (mod[yy][xx] === mod[yy][xx - 1]) { run++; if (run === 5) p += 3; else if (run > 5) p++; } else run = 1; } }
    for (xx = 0; xx < size; xx++) { var run2 = 1; for (yy = 1; yy < size; yy++) { if (mod[yy][xx] === mod[yy - 1][xx]) { run2++; if (run2 === 5) p += 3; else if (run2 > 5) p++; } else run2 = 1; } }
    for (yy = 0; yy < size - 1; yy++) for (xx = 0; xx < size - 1; xx++) { var c = mod[yy][xx]; if (c === mod[yy][xx + 1] && c === mod[yy + 1][xx] && c === mod[yy + 1][xx + 1]) p += 3; }
    for (yy = 0; yy < size; yy++) for (xx = 0; xx < size; xx++) if (mod[yy][xx]) dark++;
    return p + Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10;
  }
  var best = 0, bestP = Infinity;
  for (var m = 0; m < 8; m++) { applyMask(m); drawFormat(m); var pp = penalty(); if (pp < bestP) { bestP = pp; best = m; } applyMask(m); }
  applyMask(best); drawFormat(best);
  return { size: size, dark: function (x: any, y: any) { return mod[y][x]; } };
}

const CRC_TABLE = (() => { const t: number[] = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t.push(c >>> 0); } return t; })();
function crc32(b: Uint8Array) { let c = 0xFFFFFFFF; for (const x of b) c = CRC_TABLE[(c ^ x) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
async function deflate(b: Uint8Array) {
  const stream = new Blob([b as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
// black-and-white PNG of a QR code, 4-module quiet zone
export async function qrPng(text: string, scale = 6) {
  const q = qrMatrix(text), n = (q.size + 8) * scale, raw = new Uint8Array(n * (n + 1));
  for (let y = 0; y < n; y++) {
    raw[y * (n + 1)] = 0;
    for (let x = 0; x < n; x++) {
      const mx = Math.floor(x / scale) - 4, my = Math.floor(y / scale) - 4;
      raw[y * (n + 1) + 1 + x] = mx >= 0 && my >= 0 && mx < q.size && my < q.size && q.dark(mx, my) ? 0 : 255;
    }
  }
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length), dv = new DataView(out.buffer);
    dv.setUint32(0, data.length); out.set(new TextEncoder().encode(type), 4); out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13), hv = new DataView(ihdr.buffer);
  hv.setUint32(0, n); hv.setUint32(4, n); ihdr[8] = 8; ihdr[9] = 0; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', await deflate(raw)), chunk('IEND', new Uint8Array(0))];
  const png = new Uint8Array(parts.reduce((a, p) => a + p.length, 0)); let o = 0; for (const p of parts) { png.set(p, o); o += p.length; }
  let bin = ''; for (let i = 0; i < png.length; i += 0x8000) bin += String.fromCharCode(...png.subarray(i, i + 0x8000));
  return btoa(bin);
}
function safeUrl(u: string | null) { return u && /^https?:\/\/\S+$/i.test(u) ? u : null; }
// HTML block under the email (and the plain-text version); the QR code is attached inline as cid:perks-qr
export async function extrasBlock(x: Extras | null, opts: { review?: boolean } = {}) {
  const empty = { html: '', text: '', attachments: [] as Attachment[] };
  if (!x) return empty;
  const perks = safeUrl(x.perks_url), attachments: Attachment[] = [];
  let html = '', text = '';
  // Google review button (receipts only)
  const review = opts.review ? safeUrl(x.review_url ?? null) : null;
  if (review) {
    const bc0 = x.brand_color && HEX.test(x.brand_color) ? x.brand_color : null;
    html += `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px;border:1px solid #e5e5e5;border-radius:10px"><tr><td align="center" style="padding:16px">` +
      `<div style="font-size:20px;color:#f5b301;letter-spacing:2px">★★★★★</div>` +
      `<div style="font-size:15px;font-weight:700;color:#111;margin-top:4px">${esc(x.review_text || 'Enjoyed your visit? Leave us a Google review')}</div>` +
      `<a href="${esc(review)}" style="display:inline-block;margin-top:10px;padding:10px 22px;background:${bc0 ? buttonColor(bc0) : '#1a73e8'};color:#fff;font-weight:700;text-decoration:none;border-radius:8px">Leave a review</a></td></tr></table>`;
    text += `\n${x.review_text || 'Enjoyed your visit? Leave us a Google review'}: ${review}`;
  }
  if (perks) {
    let img = '';
    try { attachments.push({ filename: 'perks-qr.png', content: await qrPng(perks), content_id: 'perks-qr' }); img = '<img src="cid:perks-qr" width="132" height="132" alt="Perks QR code" style="display:block;margin:0 auto 8px;border:0">'; } catch { /* button only */ }
    const bc = x.brand_color && HEX.test(x.brand_color) ? x.brand_color : null;
    html += `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px;background:${bc ? tint(bc, 0.88) : '#fff8d6'};border-radius:10px"><tr><td align="center" style="padding:16px">${img}` +
      `<div style="font-size:15px;font-weight:700;color:#111">${esc(x.perks_text || 'Join Perks for coupons and rewards')}</div>` +
      `<a href="${esc(perks)}" style="display:inline-block;margin-top:10px;padding:10px 22px;background:${bc ? buttonColor(bc) : '#d40511'};color:#fff;font-weight:700;text-decoration:none;border-radius:8px">Join Perks</a></td></tr></table>`;
    text += `\n${x.perks_text || 'Join Perks for coupons and rewards'}: ${perks}`;
  }
  const socials = ([['Facebook', x.facebook], ['Instagram', x.instagram], ['TikTok', x.tiktok]] as [string, string | null][])
    .map(([n, u]) => [n, safeUrl(u)] as [string, string | null]).filter(([, u]) => u);
  if (socials.length) {
    html += `<div style="text-align:center;margin-top:16px;font-size:13px;color:#666">Follow us<div style="margin-top:6px">` +
      socials.map(([n, u]) => `<a href="${esc(u)}" style="display:inline-block;margin:0 4px;padding:6px 12px;border:1px solid #ddd;border-radius:16px;color:#111;text-decoration:none;font-weight:700">${n}</a>`).join('') + '</div></div>';
    text += '\nFollow us: ' + socials.map(([n, u]) => `${n} ${u}`).join(' · ');
  }
  if (x.message) {
    html += `<div style="text-align:center;margin-top:16px;font-size:13px;color:#444;white-space:pre-line">${esc(x.message)}</div>`;
    text += '\n' + x.message;
  }
  return { html, text: text.trim(), attachments };
}
function addExtras(m: { html: string; text: string; subject: string }, ex: { html: string; text: string }) {
  if (!ex.html) return m;
  const marker = '</td></tr></table></td></tr></table></body>';
  return { ...m, html: m.html.replace(marker, ex.html + marker), text: m.text + '\n\n' + ex.text };
}

const PKG_TYPES: Record<string, string> = { env: 'Envelope', padded: 'Padded envelope', pak: 'Pak', small: 'Small box', medium: 'Medium box', large: 'Large box', crate: 'Crate or pallet', other: 'Package' };
type Fee = { free_days: number; daily_fee: number; per_package: number };
export type Notice = {
  store_id: string; store_name: string; from_email: string | null; from_name: string | null; reply_to: string | null; address: string | null; location: string | null; timezone: string;
  customer: { first_name: string | null; last_name: string | null; business_name: string | null; email: string | null };
  for_name?: { id: number; name: string; kind: string; email: string | null } | null;
  packages: { id: number; carrier: string; pkg_type: string; tracking: string | null; received_at: string; plan: string; fee: Fee }[];
};

export function buildPackageEmail(d: Notice) {
  const n = d.packages.length, fn = d.for_name;
  const first = (fn ? (fn.kind === 'person' ? fn.name.split(/\s+/)[0] : fn.name) : (d.customer.first_name || d.customer.business_name || '')).trim();
  const day = (iso: string) => { try { return new Date(iso).toLocaleString('en-US', { timeZone: d.timezone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); } catch { return iso; } };
  const tail = (t: string | null) => t ? (t.length > 8 ? '…' + t.slice(-6) : t) : '';
  const items = d.packages.map((k) => `<tr><td style="padding:8px 0;border-top:1px solid #eee"><b>${esc(k.carrier)}</b> · ${esc(PKG_TYPES[k.pkg_type] || 'Package')}` +
    `${k.tracking ? `<div style="color:#666;font-size:12px">Tracking ${esc(tail(k.tracking))}</div>` : ''}</td><td style="padding:8px 0;border-top:1px solid #eee;text-align:right;color:#666;font-size:13px">Arrived ${esc(day(k.received_at))}</td></tr>`).join('');
  const f = d.packages[0].fee;
  // storage depends on the package size: quote one rate only when every package has the same one
  const same = d.packages.every((k) => Number(k.fee.free_days) === Number(f.free_days) && Number(k.fee.daily_fee) === Number(f.daily_fee));
  const minFree = Math.min(...d.packages.map((k) => Number(k.fee.free_days) || 0));
  const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`;
  const storage = same ? `free for ${days(Number(f.free_days))}, then ${money(f.daily_fee)} per day` : `free for ${days(minFree)} or more, then a daily storage fee by package size`;
  const feeNote = d.packages.some((k) => k.plan === 'hold' && (Number(k.fee.per_package) || Number(k.fee.daily_fee)))
    ? `Package holding is ${Number(f.per_package) ? money(f.per_package) + ' per package' : 'free'}${d.packages.some((k) => Number(k.fee.daily_fee)) ? ', ' + storage : ''}.`
    : d.packages.some((k) => Number(k.fee.daily_fee)) ? (same ? `Please pick up within ${days(Number(f.free_days))} to avoid a storage fee of ${money(f.daily_fee)} per day.` : `Please pick up within ${days(minFree)} to avoid storage fees, which depend on the package size.`) : '';
  const where = [d.address, d.location].filter(Boolean).join(', ');
  const html = `<!doctype html><html><body style="margin:0;background:#f4f4f4;font-family:Arial,Helvetica,sans-serif;color:#111">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f4;padding:24px 0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#fff;border-radius:10px;overflow:hidden">
<tr><td style="background:#ffcc00;padding:18px 24px;font-size:18px;font-weight:700;color:#d40511">${esc(d.store_name)}</td></tr>
<tr><td style="padding:20px 24px">
<div style="font-size:17px;font-weight:700">${n === 1 ? 'A package is' : n + ' packages are'} ready for pickup</div>
<div style="font-size:15px;margin-top:8px">${first ? 'Hi ' + esc(first) + ', we' : 'We'} received ${n === 1 ? 'a package' : 'packages'} for you and ${n === 1 ? 'it is' : 'they are'} waiting at the counter.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:14px;font-size:14px">${items}</table>
<div style="font-size:14px;margin-top:16px;padding:12px;background:#f7f7f7;border-radius:8px">Bring a photo ID. Someone else can pick up for you if they are on your authorized pickup list.${feeNote ? '<br><br>' + esc(feeNote) : ''}</div>
${where ? `<div style="color:#666;font-size:13px;margin-top:14px">${esc(where)}</div>` : ''}
<div style="color:#666;font-size:12px;margin-top:20px">Questions? Just reply to this email.</div>
</td></tr></table></td></tr></table></body></html>`;
  const text = [d.store_name, '', `${first ? 'Hi ' + first + ', w' : 'W'}e received ${n === 1 ? 'a package' : n + ' packages'} for you. ${n === 1 ? 'It is' : 'They are'} ready for pickup.`, '',
    ...d.packages.map((k) => `- ${k.carrier} ${PKG_TYPES[k.pkg_type] || 'Package'}${k.tracking ? ' (tracking ' + tail(k.tracking) + ')' : ''}, arrived ${day(k.received_at)}`), '',
    'Bring a photo ID. Someone else can pick up for you if they are on your authorized pickup list.', ...(feeNote ? [feeNote] : []), ...(where ? ['', where] : [])].join('\n');
  const subject = `${n === 1 ? 'Your package is' : n + ' packages are'} ready for pickup at ${d.from_name || d.store_name}`;
  return { html, text, subject };
}

// ---------- invoices (a held ticket the customer will pay at the counter) ----------
export type Invoice = {
  held_id: number; store_id: string; created_at: string; timezone: string; store_name: string; store_address: string | null; location: string | null; phone: string | null;
  from_email: string | null; from_name: string | null; reply_to: string | null;
  invoice: { number: number | null; date: string; by?: string; customer: { name?: string; business?: string; email?: string; phone?: string };
    lines: { description: string; qty: number; price: number; disc: number; label?: string; net: number }[]; sub: number; disc: number; tax: number; taxLabel: string; total: number; note?: string };
};
const c2 = (n: unknown) => money(Number(n || 0) / 100);
export function buildInvoiceEmail(d: Invoice) {
  const v = d.invoice, no = 'INV-' + (v.number || d.held_id);
  const first = String(v.customer?.name || '').trim().split(/\s+/)[0];
  const day = (() => { try { return new Date(v.date || d.created_at).toLocaleDateString('en-US', { timeZone: d.timezone, month: 'long', day: 'numeric', year: 'numeric' }); } catch { return ''; } })();
  const row = (l: string, r: string, strong = false) => `<tr><td style="padding:3px 0;${strong ? 'font-weight:700;font-size:16px' : 'color:#444'}">${l}</td><td style="padding:3px 0;text-align:right;${strong ? 'font-weight:700;font-size:16px' : ''}">${r}</td></tr>`;
  const items = (v.lines || []).map((l) => `<tr><td style="padding:6px 0 0">${esc(l.description)}<div style="color:#666;font-size:12px">${esc(l.qty)} × ${c2(l.price)}${Number(l.disc) ? ' · ' + esc(l.label || 'Discount') + ' ' + c2(-Number(l.disc)) : ''}</div></td><td style="padding:6px 0 0;text-align:right;vertical-align:top">${c2(l.net)}</td></tr>`).join('');
  const where = [d.store_address, d.location].filter(Boolean).join(', ');
  const html = `<!doctype html><html><body style="margin:0;background:#f4f4f4;font-family:Arial,Helvetica,sans-serif;color:#111">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f4;padding:24px 0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#fff;border-radius:10px;overflow:hidden">
<tr><td style="background:#ffcc00;padding:18px 24px;font-size:18px;font-weight:700;color:#d40511">${esc(d.store_name)}</td></tr>
<tr><td style="padding:20px 24px">
<div style="font-size:17px;font-weight:700">Invoice ${esc(no)}</div>
<div style="color:#666;font-size:13px;margin-top:4px">${esc(day)}</div>
<div style="font-size:15px;margin-top:12px">${first ? 'Hi ' + esc(first) + ', h' : 'H'}ere is your invoice. Please pay at the counter when you come in.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:16px;font-size:14px;border-top:1px solid #eee">${items}</table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:12px;font-size:14px;border-top:1px solid #eee;padding-top:8px">
${row('Subtotal', c2(v.sub))}${Number(v.disc) ? row('Discounts', c2(-Number(v.disc))) : ''}${row(esc(v.taxLabel || 'Tax'), c2(v.tax))}${row('Amount due', c2(v.total), true)}
</table>
${v.note ? `<div style="font-size:14px;margin-top:16px;padding:12px;background:#f7f7f7;border-radius:8px">${esc(v.note)}</div>` : ''}
<div style="font-size:14px;margin-top:16px;padding:12px;background:#fff8d6;border-radius:8px">Pay at ${esc(d.from_name || d.store_name)}${where ? ', ' + esc(where) : ''}. Mention invoice ${esc(no)}.${d.phone ? ' Questions? Call ' + esc(d.phone) + '.' : ''}</div>
<div style="color:#666;font-size:12px;margin-top:20px">This is an invoice, not a receipt. Questions? Just reply to this email.</div>
</td></tr></table></td></tr></table></body></html>`;
  const text = [d.store_name, '', `Invoice ${no} · ${day}`, '', ...(v.lines || []).map((l) => `${l.description}  ${l.qty} x ${c2(l.price)}  ${c2(l.net)}`), '',
    `Subtotal ${c2(v.sub)}`, ...(Number(v.disc) ? [`Discounts ${c2(-Number(v.disc))}`] : []), `${v.taxLabel || 'Tax'} ${c2(v.tax)}`, `Amount due ${c2(v.total)}`, ...(v.note ? ['', v.note] : []), '',
    `Please pay at the counter${where ? ': ' + where : ''}. Mention invoice ${no}. This is not a receipt.`].join('\n');
  return { html, text, subject: `Invoice ${no} from ${d.from_name || d.store_name} · ${c2(v.total)}` };
}

// ---------- mailbox notices: renewal, past due, cancelled ----------
export type MbNotice = {
  store_id: string; notice: 'renewal' | 'past_due' | 'cancelled'; rental_id: number; store_name: string; from_email: string | null; from_name: string | null; reply_to: string | null;
  address: string | null; location: string | null; phone: string | null; box: number; service_level: string; term: string; paid_through: string; closed_on: string | null;
  days_left: number; customer: { first_name: string | null; last_name: string | null; business_name: string | null; email: string | null };
  names: { kind: string; name: string }[]; quote: { amount: number | null; late_fee: number; total: number | null; months: number }; text: string;
};
const LEVEL: Record<string, string> = { personal: 'Personal', business: 'Business', corporate: 'Corporate' };
const TERM: Record<string, string> = { '6': '6 months', '12': '12 months', m2m: 'Month to month' };
function longDate(iso: string | null) { if (!iso) return ''; const [y, m, d] = iso.slice(0, 10).split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' }); }
function nextDay(iso: string) { const [y, m, d] = iso.slice(0, 10).split('-').map(Number); const t = new Date(Date.UTC(y, m - 1, d + 1)); return t.toISOString().slice(0, 10); }
export function buildMailboxNotice(d: MbNotice) {
  const first = (d.customer.first_name || d.customer.business_name || '').trim();
  const title = d.notice === 'renewal' ? `Mailbox ${d.box} renewal reminder` : d.notice === 'past_due' ? `Mailbox ${d.box} is past due` : `Mailbox ${d.box} has been closed`;
  const rows: [string, string][] = [['Mailbox', String(d.box)]];
  if (d.notice !== 'cancelled') {
    rows.push(['Plan', `${LEVEL[d.service_level] || d.service_level} · ${TERM[d.term] || d.term}`]);
    rows.push([d.notice === 'past_due' ? 'Was due' : 'Renews on', longDate(nextDay(d.paid_through))]);
    if (d.quote && d.quote.amount != null) {
      rows.push([`Renewal (${d.quote.months} month${d.quote.months === 1 ? '' : 's'})`, money(d.quote.amount)]);
      if (Number(d.quote.late_fee) > 0) rows.push(['Late fee', money(d.quote.late_fee)]);
      if (Number(d.quote.late_fee) > 0) rows.push(['Total due', money(Number(d.quote.total))]);
    }
  } else {
    rows.push(['Closed on', longDate(d.closed_on)]);
  }
  const names = (d.names || []).map((n) => n.name);
  const where = [d.address, d.location].filter(Boolean).join(', ');
  const html = `<!doctype html><html><body style="margin:0;background:#f4f4f4;font-family:Arial,Helvetica,sans-serif;color:#111">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f4;padding:24px 0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#fff;border-radius:10px;overflow:hidden">
<tr><td style="background:#ffcc00;padding:18px 24px;font-size:18px;font-weight:700;color:#d40511">${esc(d.store_name)}</td></tr>
<tr><td style="padding:20px 24px">
<div style="font-size:17px;font-weight:700">${esc(title)}</div>
${first ? '<div style="font-size:15px;margin-top:8px">Hi ' + esc(first) + ',</div>' : ''}<div style="font-size:15px;margin-top:8px">${esc(d.text)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:14px;font-size:14px">${rows.map(([k, v], i) =>
    `<tr><td style="padding:7px 0;border-top:1px solid #eee;color:#555">${esc(k)}</td><td style="padding:7px 0;border-top:1px solid #eee;text-align:right;${i === rows.length - 1 && d.notice === 'past_due' ? 'font-weight:700' : ''}">${esc(v)}</td></tr>`).join('')}</table>
${names.length ? `<div style="font-size:13px;color:#555;margin-top:12px">Also on this box: ${esc(names.join(', '))}</div>` : ''}
${where || d.phone ? `<div style="color:#666;font-size:13px;margin-top:16px">${esc([where, d.phone].filter(Boolean).join(' · '))}</div>` : ''}
<div style="color:#666;font-size:12px;margin-top:20px">Questions? Just reply to this email.</div>
</td></tr></table></td></tr></table></body></html>`;
  const text = [d.store_name, '', title, '', ...(first ? ['Hi ' + first + ','] : []), d.text, '', ...rows.map(([k, v]) => `${k}: ${v}`),
    ...(names.length ? ['', 'Also on this box: ' + names.join(', ')] : []), ...(where || d.phone ? ['', [where, d.phone].filter(Boolean).join(' · ')] : [])].join('\n');
  return { html, text, subject: `${title} · ${d.from_name || d.store_name}` };
}

// ---------- consignment statements (one consignor, one period) ----------
export type ConsignStatement = {
  store_id: string; from: string; to: string; year: number; store_name: string; location: string | null; address: string | null; payout_day: number;
  from_email: string | null; from_name: string | null; reply_to: string | null;
  supplier: { dept: string; supplier: string; business_name: string | null; contact_name: string | null; email: string | null; address: string | null; store_pct: number;
    sold: number; qty: number; year_sold: number; lines: { at: string; ticket: number; item: string; qty: number; net: number }[] };
};
export function consignAmounts(d: ConsignStatement) {
  const s = d.supplier, share = Math.round(Number(s.sold) * Number(s.store_pct)) / 100, ysh = Math.round(Number(s.year_sold) * Number(s.store_pct)) / 100;
  return { share, owed: Math.round((Number(s.sold) - share) * 100) / 100, year_owed: Math.round((Number(s.year_sold) - ysh) * 100) / 100 };
}
export function buildConsignStatement(d: ConsignStatement, opts: { check?: string | null; note?: string | null } = {}) {
  const s = d.supplier, a = consignAmounts(d), name = d.from_name || d.store_name;
  const first = String(s.contact_name || s.business_name || s.supplier || '').trim().split(/\s+/)[0];
  const ld = (iso: string) => longDate(iso);
  const month = d.from.slice(8) === '01' && d.from.slice(0, 7) === d.to.slice(0, 7) && Number(d.to.slice(8)) === new Date(Date.UTC(Number(d.to.slice(0, 4)), Number(d.to.slice(5, 7)), 0)).getUTCDate();
  const period = month ? new Date(d.from + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }) : `${ld(d.from)} – ${ld(d.to)}`;
  const pay = new Date(Date.UTC(Number(d.to.slice(0, 4)), Number(d.to.slice(5, 7)), Math.min(28, d.payout_day || 10))).toISOString().slice(0, 10);
  const check = String(opts.check || '').trim(), note = String(opts.note || '').trim();
  const payLine = check ? `Your payment of <b>${money(a.owed)}</b> is check #${esc(check)}.` : `Your payment of <b>${money(a.owed)}</b> will be paid by ${esc(ld(pay))}.`;
  const items = s.lines.map((l) => `<tr><td style="padding:6px 0;border-top:1px solid #eee;color:#555;white-space:nowrap">${esc(ld(l.at).replace(/, \d{4}$/, ''))}</td><td style="padding:6px 8px;border-top:1px solid #eee">${esc(l.item)}${Number(l.qty) < 0 ? ' <span style="color:#b91c1c">(return)</span>' : Number(l.qty) !== 1 ? ` <span style="color:#666">× ${l.qty}</span>` : ''}</td><td style="padding:6px 0;border-top:1px solid #eee;text-align:right">${money(l.net)}</td></tr>`).join('');
  const row = (k: string, v: string, strong = false) => `<tr><td style="padding:4px 0;${strong ? 'font-weight:700;font-size:16px' : 'color:#444'}">${k}</td><td style="padding:4px 0;text-align:right;${strong ? 'font-weight:700;font-size:16px' : ''}">${v}</td></tr>`;
  const where = [d.address, d.location].filter(Boolean).join(', ');
  const html = `<!doctype html><html><body style="margin:0;background:#f4f4f4;font-family:Arial,Helvetica,sans-serif;color:#111">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f4;padding:24px 0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#fff;border-radius:10px;overflow:hidden">
<tr><td style="background:#ffcc00;padding:18px 24px;font-size:18px;font-weight:700;color:#d40511">${esc(name)}</td></tr>
<tr><td style="padding:20px 24px">
<div style="font-size:17px;font-weight:700">Consignment statement · ${esc(period)}</div>
<div style="color:#666;font-size:13px;margin-top:4px">${esc(s.business_name || s.supplier)}</div>
<div style="font-size:15px;margin-top:14px">${first ? 'Hi ' + esc(first) + ', h' : 'H'}ere is what sold at ${esc(name)} for ${esc(period)}. ${payLine}</div>
${note ? `<div style="font-size:14px;margin-top:12px;padding:12px;background:#f7f7f7;border-radius:8px;white-space:pre-line">${esc(note)}</div>` : ''}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:16px;font-size:14px">
<tr><td style="padding:0 0 6px;color:#666;font-size:12px">Date</td><td style="padding:0 8px 6px;color:#666;font-size:12px">Item</td><td style="padding:0 0 6px;color:#666;font-size:12px;text-align:right">Sold for</td></tr>${items}</table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:12px;font-size:14px;border-top:2px solid #111;padding-top:8px">
${row(`Total sold (${s.qty} item${Number(s.qty) === 1 ? '' : 's'})`, money(s.sold))}${row(`Store keeps (${s.store_pct}%)`, money(-a.share))}${row('Paid to you', money(a.owed), true)}${check ? row('Check number', esc(check)) : row('Paid by', esc(ld(pay)))}
</table>
<div style="font-size:13px;color:#555;margin-top:14px">${esc(d.year)} so far: sold ${money(s.year_sold)}, your share ${money(a.year_owed)}. Amounts are before sales tax.</div>
${where ? `<div style="color:#666;font-size:13px;margin-top:14px">${esc(where)}</div>` : ''}
<div style="color:#666;font-size:12px;margin-top:20px">Questions about your statement? Just reply to this email.</div>
</td></tr></table></td></tr></table></body></html>`;
  const text = [name, `Consignment statement · ${period}`, s.business_name || s.supplier, '',
    `${first ? 'Hi ' + first + ', h' : 'H'}ere is what sold at ${name} for ${period}. ` + (check ? `Your payment of ${money(a.owed)} is check #${check}.` : `Your payment of ${money(a.owed)} will be paid by ${ld(pay)}.`),
    ...(note ? ['', note] : []), '', ...s.lines.map((l) => `${ld(l.at)}  ${l.item}${Number(l.qty) !== 1 ? ' x ' + l.qty : ''}  ${money(l.net)}`), '',
    `Total sold: ${money(s.sold)}`, `Store keeps (${s.store_pct}%): ${money(-a.share)}`, `Paid to you: ${money(a.owed)}`, check ? `Check number: ${check}` : `Paid by: ${ld(pay)}`, '',
    `${d.year} so far: sold ${money(s.year_sold)}, your share ${money(a.year_owed)}. Amounts are before sales tax.`, ...(where ? ['', where] : [])].join('\n');
  return { html, text, subject: `Your consignment statement · ${period} · ${name}`, owed: a.owed };
}

// ---------------------------------------------------------------------------
// Bookkeeping: sales downloads (CSV / Excel / QuickBooks Online journal) and the month-end email
// ---------------------------------------------------------------------------
type BookDay = { store_id: string; day: string; tickets: number; gross: number; discounts: number; returns: number; net: number; taxable: number; nontaxable: number;
  tax: number; total: number; cash: number; card: number; other: number; credit?: number; cost: number; paid_outs: number; departments: Record<string, number> };
export type SalesReport = {
  from: string; to: string; stores: { id: string; name: string; location: string | null; timezone: string }[];
  totals: { tickets: number; gross: number; discounts: number; returns: number; net: number; taxable: number; nontaxable: number; tax: number; total: number; cost: number; paid_outs: number; sale_days: number };
  by_department: { name: string; qty: number; net: number; cost: number }[];
  by_associate: { name: string; tickets: number; net: number; returns: number }[];
  by_method: { method: string; brand: string | null; count: number; amount: number }[];
  by_day: BookDay[];
};
export type SaleLine = { store_id: string; day: string; time: string; number: number; line_no: number; associate: string | null; customer: string | null; department: string;
  description: string; qty: number; unit_price: number; discount: number; net: number; taxable: boolean; tax_rate: number; cost: number; paid_with: string | null; return_reason: string | null };
export type BookConfig = { store_name: string; location: string | null; bookkeeper_email: string | null; cash: string; card: string; other: string; credit?: string; sales: string; tax: string; diff: string;
  qb_location: string; from_email: string | null; from_name: string | null };

const r2 = (v: unknown) => Math.round(Number(v || 0) * 100) / 100;
const csvCell = (v: unknown) => { const s = v === null || v === undefined ? '' : String(v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
export const toCsv = (rows: unknown[][]) => '\ufeff' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
const mdy = (d: string) => `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}`;
const storeLabel = (r: SalesReport, id: string) => { const s = r.stores.find((x) => x.id === id); return s ? [s.name, s.location].filter(Boolean).join(' - ') : id; };

export function dailyRows(r: SalesReport) {
  const head = ['Store', 'Date', 'Tickets', 'Gross sales', 'Discounts', 'Returns', 'Net sales', 'Taxable sales', 'Non-taxable sales', 'Sales tax', 'Total collected', 'Cash', 'Card', 'Other', 'Store credit', 'Paid outs', 'Cost of products'];
  return [head, ...r.by_day.map((d) => [storeLabel(r, d.store_id), d.day, Number(d.tickets), r2(d.gross), r2(-d.discounts), r2(d.returns), r2(d.net), r2(d.taxable), r2(d.nontaxable), r2(d.tax), r2(d.total), r2(d.cash), r2(d.card), r2(d.other), r2(d.credit), r2(d.paid_outs), r2(d.cost)])];
}
export function lineRows(r: SalesReport, lines: SaleLine[]) {
  const head = ['Store', 'Date', 'Time', 'Ticket', 'Line', 'Associate', 'Customer', 'Department', 'Description', 'Qty', 'Unit price', 'Discount', 'Net', 'Taxable', 'Tax rate %', 'Cost', 'Paid with', 'Return reason'];
  return [head, ...lines.map((l) => [storeLabel(r, l.store_id), l.day, l.time, Number(l.number), Number(l.line_no), l.associate || '', l.customer || '', l.department, l.description, Number(l.qty), r2(l.unit_price), r2(-l.discount), r2(l.net), l.taxable ? 'Yes' : 'No', Number(l.tax_rate), r2(l.cost), l.paid_with || '', l.return_reason || ''])];
}
// QuickBooks Online journal entry import: one balanced entry per store per day.
// Payments are debits (cash, card, other), each department's net sales and the sales tax are credits; any gap goes to the over/short account.
export function journalRows(r: SalesReport, cfg: Record<string, BookConfig>) {
  const out: unknown[][] = [['Journal No', 'Journal Date', 'Account Name', 'Debits', 'Credits', 'Description', 'Location']];
  for (const d of r.by_day) {
    const c = cfg[d.store_id]; if (!c) continue;
    const no = (d.store_id.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10) + '-' + d.day.replace(/-/g, '')).slice(0, 21);
    const lines: [string, number, string][] = [];   // account, amount (+ debit / - credit), description
    lines.push([c.cash, r2(d.cash), 'Cash'], [c.card, r2(d.card), 'Card'], [c.other, r2(d.other), 'Other payments'], [c.credit || 'Store Credit', r2(d.credit), 'Store credit used (or given on a refund)']);
    Object.keys(d.departments || {}).sort().forEach((k) => lines.push([c.sales, -r2(d.departments[k]), 'Net sales: ' + k]));
    lines.push([c.tax, -r2(d.tax), 'Sales tax']);
    const gap = r2(lines.reduce((s, l) => s + l[1], 0));
    if (gap) lines.push([c.diff, -gap, 'Payments vs. sales difference']);
    for (const [acct, amt, desc] of lines) {
      if (!amt) continue;
      out.push([no, mdy(d.day), acct, amt > 0 ? amt.toFixed(2) : '', amt < 0 ? (-amt).toFixed(2) : '', 'ShipDesk Counter sales · ' + desc, c.qb_location]);
    }
  }
  return out;
}
export function summaryRows(r: SalesReport) {
  const head = ['Store', 'Tickets', 'Gross sales', 'Discounts', 'Returns', 'Net sales', 'Taxable sales', 'Non-taxable sales', 'Sales tax', 'Total collected', 'Cash', 'Card', 'Other', 'Store credit', 'Paid outs', 'Cost of products', 'Gross profit'];
  const sum = (id: string | null) => {
    const ds = r.by_day.filter((d) => id === null || d.store_id === id), a = (k: keyof BookDay) => r2(ds.reduce((s, d) => s + Number(d[k] || 0), 0));
    return [id === null ? 'All stores' : storeLabel(r, id), a('tickets'), a('gross'), r2(-a('discounts')), a('returns'), a('net'), a('taxable'), a('nontaxable'), a('tax'), a('total'), a('cash'), a('card'), a('other'), a('credit'), a('paid_outs'), a('cost'), r2(a('net') - a('cost'))];
  };
  const rows: unknown[][] = [head, ...r.stores.map((s) => sum(s.id))];
  if (r.stores.length > 1) rows.push(sum(null));
  return rows;
}
const periodLabel = (r: SalesReport) => {
  const f = new Date(r.from + 'T12:00:00Z'), t = new Date(r.to + 'T12:00:00Z'), o: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' };
  const lastDay = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  if (r.from.slice(8) === '01' && r.from.slice(0, 7) === r.to.slice(0, 7) && Number(r.to.slice(8)) === lastDay) return f.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  return r.from === r.to ? f.toLocaleDateString('en-US', o) : f.toLocaleDateString('en-US', o) + ' – ' + t.toLocaleDateString('en-US', o);
};
export async function bookWorkbook(r: SalesReport, lines: SaleLine[], cfg: Record<string, BookConfig>) {
  const XLSX = await import('npm:xlsx@0.18.5');
  const wb = XLSX.utils.book_new();
  const add = (name: string, rows: unknown[][], widths: number[], top: unknown[][] = []) => {
    const ws = XLSX.utils.aoa_to_sheet([...top, ...rows]);
    ws['!cols'] = widths.map((w) => ({ wch: w }));
    XLSX.utils.book_append_sheet(wb, ws, name);
  };
  const stores = r.stores.map((s) => [s.name, s.location].filter(Boolean).join(' - ')).join(', ');
  add('Summary', summaryRows(r), [28, 9, 13, 11, 11, 13, 13, 15, 11, 15, 12, 12, 11, 12, 11, 15, 13],
    [['ShipDesk Counter sales'], ['Period', periodLabel(r) + ` (${r.from} to ${r.to})`], ['Stores', stores], ['Made', new Date().toISOString().slice(0, 10)], []]);
  add('Daily totals', dailyRows(r), [28, 12, 9, 13, 11, 11, 13, 13, 15, 11, 15, 12, 12, 11, 12, 11, 15]);
  add('Departments', [['Department', 'Qty', 'Net sales', 'Cost of products', 'Gross profit'], ...r.by_department.map((d) => [d.name, Number(d.qty), r2(d.net), r2(d.cost), r2(d.net - d.cost)])], [34, 8, 13, 15, 13]);
  add('Associates', [['Associate', 'Tickets', 'Net sales', 'Returns', 'Average ticket'], ...r.by_associate.map((a) => [a.name, Number(a.tickets), r2(a.net), r2(a.returns), a.tickets ? r2(a.net / a.tickets) : 0])], [24, 9, 13, 11, 14]);
  add('Payments', [['Type', 'Card brand', 'Count', 'Amount'], ...r.by_method.map((m) => [m.method === 'card' ? 'Card' : m.method === 'cash' ? 'Cash' : m.method === 'credit' ? 'Store credit' : 'Other', m.brand || '', Number(m.count), r2(m.amount)])], [12, 16, 8, 13]);
  add('Ticket lines', lineRows(r, lines), [28, 11, 7, 8, 6, 16, 20, 22, 34, 6, 11, 10, 11, 8, 10, 10, 16, 20]);
  add('QuickBooks journal', journalRows(r, cfg), [22, 12, 24, 11, 11, 48, 28]);
  return XLSX.write(wb, { type: 'base64', bookType: 'xlsx' }) as string;
}
const b64 = (s: string) => { const bytes = new TextEncoder().encode(s); let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(bin); };
const fullMonth = (r: SalesReport) => r.from.slice(8) === '01' && r.from.slice(0, 7) === r.to.slice(0, 7) && Number(r.to.slice(8)) === new Date(Date.UTC(Number(r.to.slice(0, 4)), Number(r.to.slice(5, 7)), 0)).getUTCDate();
const fileStem = (r: SalesReport) => (r.stores.length === 1 ? r.stores[0].id : 'all-stores') + '-sales-' + (fullMonth(r) ? r.from.slice(0, 7) : r.from === r.to ? r.from : r.from + '-to-' + r.to);
export async function bookFile(format: string, r: SalesReport, lines: SaleLine[], cfg: Record<string, BookConfig>) {
  const stem = fileStem(r);
  if (format === 'daily') return { filename: stem + '-daily.csv', mime: 'text/csv', content: b64(toCsv(dailyRows(r))) };
  if (format === 'lines') return { filename: stem + '-lines.csv', mime: 'text/csv', content: b64(toCsv(lineRows(r, lines))) };
  if (format === 'qbo') return { filename: stem + '-quickbooks-journal.csv', mime: 'text/csv', content: b64(toCsv(journalRows(r, cfg))) };
  return { filename: stem + '.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', content: await bookWorkbook(r, lines, cfg) };
}
export function booksEmail(r: SalesReport, c: BookConfig) {
  const t = r.totals, p = periodLabel(r), where = [c.store_name, c.location].filter(Boolean).join(' - ');
  const cash = r2(r.by_day.reduce((s, d) => s + Number(d.cash), 0)), card = r2(r.by_day.reduce((s, d) => s + Number(d.card), 0)), other = r2(r.by_day.reduce((s, d) => s + Number(d.other), 0)), credit = r2(r.by_day.reduce((s, d) => s + Number(d.credit || 0), 0));
  const rows: [string, string][] = [['Net sales', money(t.net)], ['Sales tax', money(t.tax)], ['Total collected', money(t.total)], ['Cash', money(cash)], ['Card', money(card)], ...(other ? [['Other', money(other)] as [string, string]] : []), ...(credit ? [['Store credit', money(credit)] as [string, string]] : []),
    ['Paid outs from the drawer', money(t.paid_outs)], ['Tickets', String(t.tickets)]];
  const html = `<!doctype html><html><body style="margin:0;background:#f4f4f4;font-family:Arial,Helvetica,sans-serif;color:#111"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f4;padding:24px 0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#fff;border-radius:10px;overflow:hidden"><tr><td style="background:#1a1a1a;padding:16px 24px;font-size:17px;font-weight:700;color:#fff">Sales for ${esc(p)} · ${esc(where)}</td></tr>
<tr><td style="padding:20px 24px"><div style="font-size:15px">Here are the sales from ShipDesk Counter for ${esc(where)}, ${esc(r.from)} to ${esc(r.to)}.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:14px;font-size:14px">${rows.map(([k, v]) => `<tr><td style="padding:6px 0;border-top:1px solid #eee;color:#555">${esc(k)}</td><td style="padding:6px 0;border-top:1px solid #eee;text-align:right">${esc(v)}</td></tr>`).join('')}</table>
<div style="font-size:13px;color:#333;margin-top:18px;line-height:1.5"><b>Attached</b><br>• The Excel workbook: summary, daily totals, departments, associates, payment types, every ticket line and the QuickBooks journal.<br>
• The QuickBooks Online journal as a CSV: one balanced entry per day (payments as debits; net sales by department and sales tax as credits), with the store as the Location. To import it in QuickBooks Online: Settings, Import data, Journal entries. The account names come from Settings &gt; Bookkeeping in ShipDesk Counter and must exist in the chart of accounts.</div></td></tr></table></td></tr></table></body></html>`;
  const text = [`Sales for ${p} · ${where}`, `${r.from} to ${r.to}`, '', ...rows.map(([k, v]) => `${k}: ${v}`), '', 'Attached: the Excel workbook and the QuickBooks Online journal (CSV).'].join('\n');
  return { html, text, subject: `Sales for ${p} · ${where}` };
}

// ---- a form submitted at the Counter (Forms tab): the answers, grouped by section ----
type FormAnswer = { type: string; label: string; value: unknown };
type FormSubmission = { id: number; form_name: string; store_id: string; store_name: string; location: string | null; address: string | null; answers: FormAnswer[];
  submitted_by: string | null; created_at: string; timezone: string; email_to: string | null; from_email: string | null; from_name: string | null; reply_to: string | null };
export function formValue(a: FormAnswer): string {
  const v = a.value;
  if (v == null || v === '') return '';
  if (Array.isArray(v)) return v.map((x) => String(x)).filter(Boolean).join(', ');
  if (a.type === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(String(v))) {
    const [y, m, d] = String(v).split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  }
  return String(v);
}
export function buildFormEmail(d: FormSubmission) {
  const when = new Date(d.created_at).toLocaleString('en-US', { timeZone: d.timezone || 'America/Denver', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  const where = d.store_name + (d.location ? ` (${d.location})` : '');
  // keep a heading only when something under it was answered
  const rows: { h?: string; k?: string; v?: string }[] = [];
  let pending: string | null = null;
  for (const a of d.answers || []) {
    if (a.type === 'heading') { pending = a.label; continue; }
    const v = formValue(a); if (!v) continue;
    if (pending) { rows.push({ h: pending }); pending = null; }
    rows.push({ k: a.label, v });
  }
  const meta: [string, string][] = [['Store', where], ['Submitted by', d.submitted_by || ''], ['Date', when]];
  const cell = 'padding:7px 0;border-top:1px solid #eee;vertical-align:top;font-size:14px';
  const html = `<!doctype html><html><body style="margin:0;background:#f4f4f4;font-family:Arial,Helvetica,sans-serif;color:#111"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f4;padding:24px 0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#fff;border-radius:10px;overflow:hidden"><tr><td style="background:#1a1a1a;padding:16px 24px;font-size:17px;font-weight:700;color:#fff">${esc(d.form_name)} · ${esc(where)}</td></tr>
<tr><td style="padding:18px 24px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${meta.map(([k, v]) => `<tr><td style="${cell};color:#555;width:38%">${esc(k)}</td><td style="${cell};font-weight:700">${esc(v)}</td></tr>`).join('')}</table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:12px">${rows.length ? rows.map((r) => r.h
    ? `<tr><td colspan="2" style="padding:16px 0 6px;font-size:13px;font-weight:700;color:#d40511;text-transform:uppercase;letter-spacing:.04em">${esc(r.h)}</td></tr>`
    : `<tr><td style="${cell};color:#555;width:38%">${esc(r.k || '')}</td><td style="${cell};white-space:pre-wrap">${esc(r.v || '')}</td></tr>`).join('') : `<tr><td style="${cell};color:#555">No answers were filled in.</td></tr>`}</table>
<div style="font-size:12px;color:#777;margin-top:18px">Sent from ShipDesk POS · submission #${d.id}</div></td></tr></table></td></tr></table></body></html>`;
  const text = [`${d.form_name} · ${where}`, ...meta.map(([k, v]) => `${k}: ${v}`), '', ...rows.map((r) => r.h ? `\n${r.h.toUpperCase()}` : `${r.k}: ${r.v}`), '', `ShipDesk POS · submission #${d.id}`].join('\n');
  return { html, text, subject: `${d.form_name} · ${d.store_name} · ${d.submitted_by || 'Counter'}` };
}

// ---- a drop-off receipt (USPS / UPS / FedEx / Amazon packages handed over at the counter) ----
type Dropoff = { id: number; store_id: string; store_name: string; location: string | null; address: string | null; timezone: string; customer_name: string | null; email: string | null;
  note: string | null; created_at: string; created_by_name: string | null; items: { tracking: string; carrier: string }[]; from_email: string | null; from_name: string | null; reply_to: string | null; phone_store: string | null };
const TRACK_URL: Record<string, (t: string) => string> = {
  USPS: (t) => 'https://tools.usps.com/go/TrackConfirmAction?tLabels=' + encodeURIComponent(t),
  UPS: (t) => 'https://www.ups.com/track?tracknum=' + encodeURIComponent(t),
  FedEx: (t) => 'https://www.fedex.com/fedextrack/?trknbr=' + encodeURIComponent(t),
  OnTrac: (t) => 'https://www.ontrac.com/tracking/?number=' + encodeURIComponent(t),
};
export function buildDropoffEmail(d: Dropoff) {
  const when = new Date(d.created_at).toLocaleString('en-US', { timeZone: d.timezone || 'America/Denver', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  const n = d.items.length, first = String(d.customer_name || '').trim().split(/\s+/)[0];
  const rows = d.items.map((i) => { const u = TRACK_URL[i.carrier]; const t = esc(i.tracking);
    return `<tr><td style="padding:7px 0;border-top:1px solid #eee;width:80px;font-weight:700">${esc(i.carrier)}</td><td style="padding:7px 0;border-top:1px solid #eee;font-family:monospace;font-size:13px">${u ? `<a href="${esc(u(i.tracking))}" style="color:#111">${t}</a>` : t}</td></tr>`; }).join('');
  const where = [d.address, d.location].filter(Boolean).join(', ');
  const html = `<!doctype html><html><body style="margin:0;background:#f4f4f4;font-family:Arial,Helvetica,sans-serif;color:#111">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f4;padding:24px 0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#fff;border-radius:10px;overflow:hidden">
<tr><td style="background:#ffcc00;padding:18px 24px;font-size:18px;font-weight:700;color:#d40511">${esc(d.store_name)}</td></tr>
<tr><td style="padding:20px 24px">
<div style="font-size:17px;font-weight:700">Drop-off receipt · D-${d.id}</div>
<div style="font-size:15px;margin-top:8px">${first ? 'Hi ' + esc(first) + ', we' : 'We'} received ${n === 1 ? 'your package' : 'your ' + n + ' packages'} for carrier pickup.</div>
<div style="color:#666;font-size:13px;margin-top:6px">${esc(when)}${d.created_by_name ? ' · received by ' + esc(d.created_by_name) : ''}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:14px;font-size:14px">${rows}</table>
${d.note ? `<div style="font-size:14px;margin-top:12px;padding:10px 12px;background:#f7f7f7;border-radius:8px">${esc(d.note)}</div>` : ''}
<div style="font-size:13px;color:#444;margin-top:14px">Track your package on the carrier’s website with the numbers above.</div>
${where ? `<div style="color:#666;font-size:13px;margin-top:14px">${esc([where, d.phone_store].filter(Boolean).join(' · '))}</div>` : ''}
<div style="color:#666;font-size:12px;margin-top:20px">Questions? Just reply to this email.</div>
</td></tr></table></td></tr></table></body></html>`;
  const text = [d.store_name, '', `Drop-off receipt D-${d.id}`, `${first ? 'Hi ' + first + ', we' : 'We'} received ${n === 1 ? 'your package' : 'your ' + n + ' packages'} for carrier pickup.`, when, '',
    ...d.items.map((i) => `${i.carrier}  ${i.tracking}`), ...(d.note ? ['', d.note] : []), '', 'Track your package on the carrier’s website with the numbers above.', ...(where ? ['', where] : [])].join('\n');
  return { html, text, subject: `Drop-off receipt · ${n} ${n === 1 ? 'package' : 'packages'} · ${d.from_name || d.store_name}` };
}

export async function handle(req: Request, env: { url: string; key: string; resendKey: string; pauseMs?: number }, doFetch: typeof fetch = fetch): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json(405, { error: 'Use POST' });
  let body: { ticket_id?: number; to?: string; kind?: string; stores?: string[]; store?: string; from?: string; to_date?: string; format?: string; package_ids?: number[]; again?: boolean; held_id?: number; register_id?: number; agreement_id?: number; submission_id?: number; dropoff_id?: number; dept?: string; check?: string; note?: string; rental_id?: number; customer_id?: number; notice?: string; secret?: string };
  try { body = await req.json(); } catch { return json(400, { error: 'Bad request' }); }
  // the daily automatic mailbox notices come from the database schedule with the job's key instead of a signed-in user
  const isAuto = body.kind === 'auto_notices' || body.kind === 'books_auto';
  const auth = req.headers.get('Authorization');
  if (!auth && !isAuto) return json(401, { error: 'Sign in first' });
  if (!env.resendKey) return json(500, { error: 'Email is not set up yet: add the RESEND_API_KEY secret in Supabase.' });

  const apikey = req.headers.get('apikey') || env.key;
  const rpc = (fn: string, args: unknown) => doFetch(`${env.url}/rest/v1/rpc/${fn}`, {
    method: 'POST', headers: { apikey, ...(auth && !isAuto ? { Authorization: auth } : {}), 'Content-Type': 'application/json' }, body: JSON.stringify(args),
  });
  const sendMail = async (from: string, fromName: string, to: string, replyTo: string | null, m: { html: string; text: string; subject: string }, attachments: Attachment[] = []) => {
    const payload = JSON.stringify({ from: `${fromName.replace(/[<>"]/g, '')} <${from}>`, to: [to], reply_to: replyTo || from, subject: m.subject, html: m.html, text: m.text, ...(attachments.length ? { attachments } : {}) });
    let send: Response = new Response(null, { status: 599 });
    // Resend allows only a few emails per second: when several go out back to back (Finish with many customers), wait and try again
    for (let i = 0; i < 4; i++) {
      send = await doFetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${env.resendKey}`, 'Content-Type': 'application/json' }, body: payload });
      if (send.status !== 429) break;
      const wait = Math.min(5, Number(send.headers.get('retry-after')) || 1) * (env.pauseMs ?? 1000) / 1000;
      await new Promise((ok) => setTimeout(ok, wait));
    }
    const out = await send.json().catch(() => ({}));
    return send.ok ? { ok: true as const, id: out.id as string } : { ok: false as const, error: String((out && (out.message || out.error)) || `Resend error ${send.status}`) };
  };
  // extras are optional: an older database (before 09) or an error just leaves them off
  const getExtras = async (store: string, review = false) => {
    let x: Extras | null = null;
    try { const r = await rpc('pos_receipt_extras', { p_store: store }); if (r.ok) x = await r.json() as Extras; } catch { x = null; }
    return extrasFrom(x, review);
  };
  const extrasFrom = async (x: Extras | null, review = false) => {
    const block = await extrasBlock(x, { review });
    let hasLogo = false;
    if (x && x.logo_url && /^https:\/\/\S+$/i.test(x.logo_url)) {
      try {
        const img = await doFetch(x.logo_url);
        const type = img.headers.get('content-type') || '';
        if (img.ok && /^image\/(png|jpeg|gif)/.test(type)) {
          const bytes = new Uint8Array(await img.arrayBuffer());
          if (bytes.length < 500000) {
            let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
            block.attachments.push({ filename: 'logo.' + (type.includes('png') ? 'png' : type.includes('gif') ? 'gif' : 'jpg'), content: btoa(bin), content_id: 'store-logo' });
            hasLogo = true;
          }
        }
      } catch { /* no logo: the store name shows instead */ }
    }
    return { ...block, brand: x, hasLogo };
  };
  const branded = (m: { html: string; text: string; subject: string }, ex: { html: string; text: string; brand: Extras | null; hasLogo: boolean }) =>
    ({ ...addExtras(m, ex), html: brandHeader(addExtras(m, ex).html, ex.brand, ex.hasLogo) });

  // ---- bookkeeping: downloads for the Reports page, Email now, and the monthly run on the 1st ----
  const dbError = async (res: Response, file = '31_counter_sales_reports.sql') => {
    const e = await res.json().catch(() => ({})) as { message?: string; code?: string };
    const m = e.message || `database error ${res.status}`;
    if (e.code === 'PGRST202' || /Could not find the function/i.test(m)) return json(500, { error: `The sales reports database update is missing. Run ${file} in Supabase.` });
    return json(400, { error: m });
  };
  type BookItem = { send_id: number; store_id: string; to: string; report: SalesReport; lines: SaleLine[]; config: Record<string, BookConfig> };
  const sendBooks = async (it: BookItem) => {
    const c = it.config[it.store_id];
    if (!c) return { ok: false as const, error: 'Store not found' };
    if (!c.from_email || !EMAIL_RE.test(c.from_email)) return { ok: false as const, error: 'This store has no sender email. Set it in Settings > Receipts.' };
    if (!EMAIL_RE.test(it.to || '')) return { ok: false as const, error: 'The bookkeeper email is not valid' };
    const xlsx = await bookFile('xlsx', it.report, it.lines || [], it.config), qbo = await bookFile('qbo', it.report, it.lines || [], it.config);
    return await sendMail(c.from_email, c.from_name || c.store_name, it.to, null, booksEmail(it.report, c),
      [{ filename: xlsx.filename, content: xlsx.content }, { filename: qbo.filename, content: qbo.content }]);
  };
  if (body.kind === 'books_file') {
    const args = { p_stores: body.stores || [], p_from: body.from, p_to: body.to_date };
    const [rr, lr, cr] = await Promise.all([rpc('pos_sales_report', args), body.format === 'lines' || body.format === 'xlsx' ? rpc('pos_sales_lines', args) : Promise.resolve(null), rpc('pos_books_config', { p_stores: body.stores || [] })]);
    if (!rr.ok) return await dbError(rr);
    if (lr && !lr.ok) return await dbError(lr);
    if (!cr.ok) return await dbError(cr);
    const f = await bookFile(String(body.format || 'xlsx'), await rr.json() as SalesReport, lr ? await lr.json() as SaleLine[] : [], await cr.json() as Record<string, BookConfig>);
    return json(200, { ok: true, ...f });
  }
  if (body.kind === 'books_send') {
    const res = await rpc('pos_books_now', { p_store: body.store, p_from: body.from, p_to: body.to_date, p_to_email: body.to || null });
    if (!res.ok) return await dbError(res);
    const it = await res.json() as BookItem;
    const r = await sendBooks(it);
    await rpc('pos_books_mark', { p_send: it.send_id, p_ok: r.ok, p_error: r.ok ? null : r.error });
    return r.ok ? json(200, { ok: true, to: it.to }) : json(502, { error: 'Email not sent: ' + r.error });
  }
  if (body.kind === 'books_auto') {
    if (!body.secret) return json(401, { error: 'Missing key' });
    const res = await rpc('pos_books_auto_take', { p_secret: body.secret });
    if (!res.ok) return await dbError(res);
    const items = await res.json() as BookItem[];
    let sent = 0, failed = 0;
    for (const it of items) {
      let r: { ok: boolean; error?: string };
      try { r = await sendBooks(it); } catch (e) { r = { ok: false, error: String((e as Error).message || e) }; }
      if (r.ok) sent++; else failed++;
      await rpc('pos_books_auto_done', { p_secret: body.secret, p_send: it.send_id, p_ok: r.ok, p_error: r.ok ? null : r.error });
      await new Promise((ok) => setTimeout(ok, env.pauseMs ?? 600));
    }
    return json(200, { ok: true, sent, failed });
  }

  if (isAuto) {
    if (!body.secret) return json(401, { error: 'Missing key' });
    const res = await rpc('pos_mailbox_auto_take', { p_secret: body.secret });
    if (!res.ok) {
      const e = await res.json().catch(() => ({})) as { message?: string };
      return json(res.status === 404 ? 500 : 400, { error: e.message || `database error ${res.status}` });
    }
    const items = await res.json() as { notice_id: number; to: string; data: MbNotice; extras: Extras | null }[];
    const cache = new Map<string, Awaited<ReturnType<typeof extrasFrom>>>();
    let sent = 0, failed = 0;
    for (const it of items) {
      const d = it.data;
      let r: { ok: boolean; error?: string };
      if (!d.from_email || !EMAIL_RE.test(d.from_email)) r = { ok: false, error: 'This store has no sender email. Set it in Settings > Receipts.' };
      else if (!EMAIL_RE.test(it.to)) r = { ok: false, error: 'The email on file is not valid' };
      else {
        if (!cache.has(d.store_id)) cache.set(d.store_id, await extrasFrom(it.extras));
        const ex = cache.get(d.store_id)!;
        r = await sendMail(d.from_email, d.from_name || d.store_name, it.to, d.reply_to, branded(buildMailboxNotice(d), ex), ex.attachments);
        // Resend allows a couple of emails a second
        await new Promise((ok) => setTimeout(ok, env.pauseMs ?? 600));
      }
      if (r.ok) sent++; else failed++;
      await rpc('pos_mailbox_auto_done', { p_secret: body.secret, p_notice_id: it.notice_id, p_ok: r.ok, p_error: r.ok ? null : r.error });
    }
    return json(200, { ok: true, sent, failed });
  }

  // a copy of the signed mailbox agreement (signatures attached as inline images)
  if (body.kind === 'mailbox_agreement') {
    const res = await rpc('pos_mailbox_agreement_data', { p_rental: Number(body.rental_id) });
    if (!res.ok) {
      const e = await res.json().catch(() => ({})) as { message?: string; code?: string };
      const m = e.message || `database error ${res.status}`;
      if (e.code === 'PGRST202' || /Could not find the function/i.test(m)) return json(500, { error: 'The agreements database update is missing. Run 21_counter_mailbox_agreements.sql in Supabase.' });
      return json(400, { error: m });
    }
    const a = await res.json() as { box: number; terms_html: string; customer_signature: string; associate_signature: string; store_id: string; store_name: string;
      from_email: string | null; from_name: string | null; reply_to: string | null; customer: { first_name: string | null; business_name: string | null; email: string | null } };
    const to = String(body.to || a.customer.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(to)) return json(400, { error: 'This customer has no email on file' });
    if (!a.from_email || !EMAIL_RE.test(a.from_email)) return json(400, { error: 'This store has no sender email. Set it in Settings > Receipts.' });
    const b64 = (u: string) => String(u || '').replace(/^data:image\/png;base64,/, '');
    const first = (a.customer.first_name || a.customer.business_name || '').trim();
    const terms = a.terms_html.split('{{customer_signature}}').join('cid:sig-customer').split('{{associate_signature}}').join('cid:sig-associate');
    const html = `<!doctype html><html><body style="margin:0;background:#f4f4f4;font-family:Arial,Helvetica,sans-serif;color:#111">` +
      `<div style="max-width:816px;margin:0 auto;padding:20px 0"><p style="margin:0 16px 16px;font-size:15px">${first ? 'Hi ' + esc(first) + ', h' : 'H'}ere is a copy of your signed Mailbox Service Agreement for box ${esc(a.box)}. Please keep it for your records.</p>${terms}</div></body></html>`;
    const text = `${first ? 'Hi ' + first + ', h' : 'H'}ere is a copy of your signed Mailbox Service Agreement for box ${a.box}. Please keep it for your records. Open this email in a browser or email app that shows pictures to see the full agreement.`;
    const r = await sendMail(a.from_email, a.from_name || a.store_name, to, a.reply_to, { html, text, subject: `Your mailbox agreement · Box ${a.box} · ${a.from_name || a.store_name}` },
      [{ filename: 'customer-signature.png', content: b64(a.customer_signature), content_id: 'sig-customer' }, { filename: 'associate-signature.png', content: b64(a.associate_signature), content_id: 'sig-associate' }]);
    return r.ok ? json(200, { ok: true, id: r.id, to }) : json(502, { error: 'Email not sent: ' + r.error });
  }

  // a copy of the signed consignment agreement (signatures attached as inline images)
  if (body.kind === 'consignment_agreement') {
    const res = await rpc('pos_consignment_agreement_data', { p_agreement: Number(body.agreement_id) });
    if (!res.ok) {
      const e = await res.json().catch(() => ({})) as { message?: string; code?: string };
      const m = e.message || `database error ${res.status}`;
      if (e.code === 'PGRST202' || /Could not find the function/i.test(m)) return json(500, { error: 'The consignment database update is missing. Run 36_counter_consignment.sql in Supabase.' });
      return json(400, { error: m });
    }
    const a = await res.json() as { terms_html: string; customer_signature: string; associate_signature: string; store_id: string; store_name: string;
      from_email: string | null; from_name: string | null; reply_to: string | null; consignor: { business_name: string | null; contact_name: string | null; email: string | null } };
    const to = String(body.to || a.consignor.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(to)) return json(400, { error: 'This supplier has no email on file' });
    if (!a.from_email || !EMAIL_RE.test(a.from_email)) return json(400, { error: 'This store has no sender email. Set it in Settings > Receipts.' });
    const b64 = (u: string) => String(u || '').replace(/^data:image\/png;base64,/, '');
    const first = (a.consignor.contact_name || a.consignor.business_name || '').trim().split(/\s+/)[0];
    const terms = a.terms_html.split('{{customer_signature}}').join('cid:sig-customer').split('{{associate_signature}}').join('cid:sig-associate');
    const html = `<!doctype html><html><body style="margin:0;background:#f4f4f4;font-family:Arial,Helvetica,sans-serif;color:#111">` +
      `<div style="max-width:816px;margin:0 auto;padding:20px 0"><p style="margin:0 16px 16px;font-size:15px">${first ? 'Hi ' + esc(first) + ', h' : 'H'}ere is a copy of your signed Consignment Agreement with ${esc(a.from_name || a.store_name)}. Please keep it for your records.</p>${terms}</div></body></html>`;
    const text = `${first ? 'Hi ' + first + ', h' : 'H'}ere is a copy of your signed Consignment Agreement with ${a.from_name || a.store_name}. Please keep it for your records. Open this email in a browser or email app that shows pictures to see the full agreement.`;
    const r = await sendMail(a.from_email, a.from_name || a.store_name, to, a.reply_to, { html, text, subject: `Your consignment agreement · ${a.from_name || a.store_name}` },
      [{ filename: 'consignee-signature.png', content: b64(a.customer_signature), content_id: 'sig-customer' }, { filename: 'consignor-signature.png', content: b64(a.associate_signature), content_id: 'sig-associate' }]);
    return r.ok ? json(200, { ok: true, id: r.id, to }) : json(502, { error: 'Email not sent: ' + r.error });
  }

  if (body.kind === 'hold_agreement') {
    const res = await rpc('pos_hold_agreement_data', { p_customer: Number(body.customer_id) });
    if (!res.ok) {
      const e = await res.json().catch(() => ({})) as { message?: string; code?: string };
      const m = e.message || `database error ${res.status}`;
      if (e.code === 'PGRST202' || /Could not find the function/i.test(m)) return json(500, { error: 'The Package Hold database update is missing. Run 23_counter_package_hold.sql in Supabase.' });
      return json(400, { error: m });
    }
    const a = await res.json() as { hold_number: number; terms_html: string; customer_signature: string; associate_signature: string; store_id: string; store_name: string;
      from_email: string | null; from_name: string | null; reply_to: string | null; customer: { first_name: string | null; business_name: string | null; email: string | null } };
    const to = String(body.to || a.customer.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(to)) return json(400, { error: 'This customer has no email on file' });
    if (!a.from_email || !EMAIL_RE.test(a.from_email)) return json(400, { error: 'This store has no sender email. Set it in Settings > Receipts.' });
    const b64 = (u: string) => String(u || '').replace(/^data:image\/png;base64,/, '');
    const first = (a.customer.first_name || a.customer.business_name || '').trim();
    const hn = 'H-' + a.hold_number;
    const terms = a.terms_html.split('{{customer_signature}}').join('cid:sig-customer').split('{{associate_signature}}').join('cid:sig-associate');
    const html = `<!doctype html><html><body style="margin:0;background:#f4f4f4;font-family:Arial,Helvetica,sans-serif;color:#111">` +
      `<div style="max-width:816px;margin:0 auto;padding:20px 0"><p style="margin:0 16px 16px;font-size:15px">${first ? 'Hi ' + esc(first) + ', h' : 'H'}ere is a copy of your signed Package Hold Service Agreement (hold ${esc(hn)}). Please keep it for your records.</p>${terms}</div></body></html>`;
    const text = `${first ? 'Hi ' + first + ', h' : 'H'}ere is a copy of your signed Package Hold Service Agreement (hold ${hn}). Please keep it for your records. Open this email in a browser or email app that shows pictures to see the full agreement.`;
    const r = await sendMail(a.from_email, a.from_name || a.store_name, to, a.reply_to, { html, text, subject: `Your Package Hold agreement · ${hn} · ${a.from_name || a.store_name}` },
      [{ filename: 'customer-signature.png', content: b64(a.customer_signature), content_id: 'sig-customer' }, { filename: 'associate-signature.png', content: b64(a.associate_signature), content_id: 'sig-associate' }]);
    return r.ok ? json(200, { ok: true, id: r.id, to }) : json(502, { error: 'Email not sent: ' + r.error });
  }

  // a drop-off receipt, from the store's address
  if (body.kind === 'dropoff') {
    const res = await rpc('pos_dropoff_email_data', { p_id: Number(body.dropoff_id) });
    if (!res.ok) return await dbError(res, '52_counter_dropoffs.sql');
    const d = await res.json() as Dropoff;
    const to = String(body.to || d.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(to)) return json(400, { error: 'Enter the customer’s email' });
    if (!d.from_email || !EMAIL_RE.test(d.from_email)) return json(400, { error: 'This store has no sender email. Set it in Settings > Receipts.' });
    const ex = await getExtras(d.store_id);
    const r = await sendMail(d.from_email, d.from_name || d.store_name, to, d.reply_to, branded(buildDropoffEmail(d), ex), ex.attachments);
    await rpc('pos_dropoff_mark', { p_id: d.id, p_to: to, p_ok: r.ok, p_error: r.ok ? null : r.error });
    return r.ok ? json(200, { ok: true, id: r.id, to }) : json(502, { error: 'Email not sent: ' + r.error });
  }

  // a form submitted at the Counter: email it to the form's recipients from the store's address
  if (body.kind === 'form') {
    const res = await rpc('pos_form_email_data', { p_id: Number(body.submission_id) });
    if (!res.ok) return await dbError(res, '49_counter_forms.sql');
    const d = await res.json() as FormSubmission;
    const list = String(d.email_to || '').split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
    if (!list.length || list.some((x) => !EMAIL_RE.test(x))) return json(400, { error: 'This form has no valid email to send to. An owner or manager can fix it in Forms > Edit.' });
    if (!d.from_email || !EMAIL_RE.test(d.from_email)) {
      await rpc('pos_form_mark', { p_id: d.id, p_to: list.join(', '), p_ok: false, p_error: 'No sender email for this store' });
      return json(400, { error: 'This store has no sender email. Set it in Settings > Receipts.' });
    }
    const m = buildFormEmail(d);
    const fails: string[] = [];
    for (const to of list) {
      const r = await sendMail(d.from_email, d.from_name || d.store_name, to, d.reply_to, m);
      if (!r.ok) fails.push(`${to}: ${r.error}`);
    }
    await rpc('pos_form_mark', { p_id: d.id, p_to: list.join(', '), p_ok: !fails.length, p_error: fails.length ? fails.join('; ') : null });
    return fails.length ? json(502, { error: 'Email not sent: ' + fails.join('; ') }) : json(200, { ok: true, to: list.join(', ') });
  }

  // a consignor's statement for a period (owner only), from the store's address
  if (body.kind === 'consign_statement') {
    const args = { p_store: String(body.store || ''), p_dept: String(body.dept || ''), p_from: body.from, p_to: body.to_date };
    const res = await rpc('pos_consign_statement_data', args);
    if (!res.ok) return await dbError(res, '47_counter_consign_statements.sql');
    const d = await res.json() as ConsignStatement;
    const to = String(body.to || d.supplier.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(to)) return json(400, { error: 'Enter the consignor’s email' });
    if (!d.from_email || !EMAIL_RE.test(d.from_email)) return json(400, { error: 'This store has no sender email. Set it in Settings > Receipts.' });
    const m = buildConsignStatement(d, { check: body.check, note: body.note });
    const ex = await getExtras(d.store_id);
    const r = await sendMail(d.from_email, d.from_name || d.store_name, to, d.reply_to, branded({ html: m.html, text: m.text, subject: m.subject }, { ...ex, html: '', text: '' }), ex.attachments.filter((x) => x.content_id === 'store-logo'));
    await rpc('pos_consign_statement_mark', { ...args, p_to_email: to, p_check: body.check || null, p_amount: m.owed, p_ok: r.ok, p_error: r.ok ? null : r.error });
    return r.ok ? json(200, { ok: true, id: r.id, to }) : json(502, { error: 'Email not sent: ' + r.error });
  }

  // a register closed over or short past the store's limit: email the store's managers and the owners
  if (body.kind === 'over_short') {
    const res = await rpc('pos_over_short_alert', { p_register: Number(body.register_id) });
    if (!res.ok) {
      const e = await res.json().catch(() => ({})) as { message?: string; code?: string };
      const m = e.message || `database error ${res.status}`;
      if (e.code === 'PGRST202' || /Could not find the function/i.test(m)) return json(500, { error: 'The closeout database update is missing. Run 30_counter_closeout.sql in Supabase.' });
      return json(400, { error: m });
    }
    const a = await res.json() as null | { store_name: string; location: string | null; timezone: string; limit: number; from_email: string | null; from_name: string | null; register_id: number;
      opened_by: string | null; closed_by: string | null; closed_at: string; expected_cash: number; counted_cash: number; diff: number; note: string | null; to: string[] };
    if (!a) return json(200, { ok: true, skipped: true });
    if (!a.from_email || !EMAIL_RE.test(a.from_email)) return json(400, { error: 'This store has no sender email. Set it in Settings > Receipts.' });
    const to = (a.to || []).filter((x) => EMAIL_RE.test(x));
    if (!to.length) return json(400, { error: 'No manager or owner email to send to' });
    const word = Number(a.diff) > 0 ? 'over' : 'short', amt = money(Math.abs(Number(a.diff)));
    const when = (() => { try { return new Date(a.closed_at).toLocaleString('en-US', { timeZone: a.timezone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); } catch { return a.closed_at; } })();
    const where = [a.store_name, a.location].filter(Boolean).join(' · ');
    const rows: [string, string][] = [['Store', where], ['Closed', when + (a.closed_by ? ' by ' + a.closed_by : '')], ['Opened by', a.opened_by || ''], ['Expected in drawer', money(a.expected_cash)], ['Counted', money(a.counted_cash)], [word === 'over' ? 'Over' : 'Short', amt], ['Limit', money(a.limit)], ...(a.note ? [['Note', a.note] as [string, string]] : [])];
    const html = `<!doctype html><html><body style="margin:0;background:#f4f4f4;font-family:Arial,Helvetica,sans-serif;color:#111"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f4;padding:24px 0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#fff;border-radius:10px;overflow:hidden"><tr><td style="background:#d40511;padding:16px 24px;font-size:17px;font-weight:700;color:#fff">Register ${word} ${esc(amt)}</td></tr>
<tr><td style="padding:20px 24px"><div style="font-size:15px">The register at ${esc(where)} closed ${word} by <b>${esc(amt)}</b>, more than the ${esc(money(a.limit))} limit.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:14px;font-size:14px">${rows.map(([k, v]) => `<tr><td style="padding:6px 0;border-top:1px solid #eee;color:#555">${esc(k)}</td><td style="padding:6px 0;border-top:1px solid #eee;text-align:right">${esc(v)}</td></tr>`).join('')}</table>
<div style="color:#666;font-size:12px;margin-top:18px">See ShipDesk Counter > Reports for the Z-report and over/short by associate.</div></td></tr></table></td></tr></table></body></html>`;
    const text = [`Register ${word} ${amt} at ${where}`, '', ...rows.map(([k, v]) => `${k}: ${v}`), '', 'See ShipDesk Counter > Reports for the Z-report.'].join('\n');
    let sent = 0, last = '';
    for (const t of to) {
      const r = await sendMail(a.from_email, a.from_name || a.store_name, t, null, { html, text, subject: `Register ${word} ${amt} · ${where}` });
      if (r.ok) sent++; else last = r.error || '';
      await new Promise((ok) => setTimeout(ok, env.pauseMs ?? 600));
    }
    return sent ? json(200, { ok: true, sent }) : json(502, { error: 'Email not sent: ' + last });
  }

  if (body.kind === 'invoice') {
    const res = await rpc('pos_invoice_data', { p_held: Number(body.held_id) });
    if (!res.ok) {
      const e = await res.json().catch(() => ({})) as { message?: string; code?: string };
      const m = e.message || `database error ${res.status}`;
      if (e.code === 'PGRST202' || /Could not find the function/i.test(m)) return json(500, { error: 'The invoices database update is missing. Run 28_counter_invoices.sql in Supabase.' });
      return json(400, { error: m });
    }
    const d = await res.json() as Invoice;
    const to = String(body.to || d.invoice?.customer?.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(to)) return json(400, { error: 'Enter the customer’s email' });
    if (!d.from_email || !EMAIL_RE.test(d.from_email)) return json(400, { error: 'This store has no sender email. Set it in Settings > Receipts.' });
    const ex = await getExtras(d.store_id);
    const r = await sendMail(d.from_email, d.from_name || d.store_name, to, d.reply_to, branded(buildInvoiceEmail(d), ex), ex.attachments);
    return r.ok ? json(200, { ok: true, id: r.id, to }) : json(502, { error: 'Email not sent: ' + r.error });
  }

  if (body.kind === 'mailbox_notice') {
    const b = body as { rental_id?: number; notice?: string; to?: string };
    if (!b.rental_id || !b.notice) return json(400, { error: 'Missing mailbox or notice' });
    const res = await rpc('pos_mailbox_notice_data', { p_rental: b.rental_id, p_notice: b.notice });
    if (!res.ok) {
      const e = await res.json().catch(() => ({})) as { message?: string; code?: string };
      const m = e.message || `database error ${res.status}`;
      if (e.code === 'PGRST202' || /Could not find the function/i.test(m)) return json(500, { error: 'The mailbox notices database update is missing. Run 16_counter_mailbox_names_notices.sql in Supabase.' });
      return json(400, { error: m });
    }
    const d = await res.json() as MbNotice;
    const to = String(b.to || d.customer.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(to)) return json(400, { error: 'This box holder has no email on file' });
    if (!d.from_email || !EMAIL_RE.test(d.from_email)) return json(400, { error: 'This store has no sender email. Set it in Settings > Receipts.' });
    const ex = await getExtras(d.store_id);
    const r = await sendMail(d.from_email, d.from_name || d.store_name, to, d.reply_to, branded(buildMailboxNotice(d), ex), ex.attachments);
    await rpc('pos_mark_mailbox_notice', { p_rental: d.rental_id, p_notice: d.notice, p_channel: 'email', p_to: to, p_ok: r.ok, p_error: r.ok ? null : r.error });
    return r.ok ? json(200, { ok: true, id: r.id, to }) : json(502, { error: 'Email not sent: ' + r.error });
  }

  if (body.kind === 'package') {
    let ids = (body.package_ids || []).map(Number).filter(Boolean);
    if (!ids.length) return json(400, { error: 'Missing packages' });
    // a package is emailed once; only "Email ready for pickup again" (again: true) sends it a second time
    if (!body.again) {
      const nr = await rpc('pos_packages_notified', { p_ids: ids });
      if (nr.ok) {
        const done = ((await nr.json().catch(() => [])) || []).map(Number);
        ids = ids.filter((i) => !done.includes(i));
        if (!ids.length) return json(200, { ok: true, skipped: true });
      }
    }
    const res = await rpc('pos_package_notice_data', { p_ids: ids });
    if (!res.ok) {
      const e = await res.json().catch(() => ({})) as { message?: string; code?: string };
      const m = e.message || `database error ${res.status}`;
      if (e.code === 'PGRST202' || /Could not find the function/i.test(m)) return json(500, { error: 'The packages database update is missing. Run 08_counter_packages.sql in Supabase.' });
      return json(400, { error: m });
    }
    const d = await res.json() as Notice;
    // packages for one of the extra names on a box go to that name's email; otherwise (or without one) to the box holder
    const to = String(body.to || (d.for_name && d.for_name.email) || d.customer.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(to)) return json(400, { error: 'This customer has no email on file' });
    if (!d.from_email || !EMAIL_RE.test(d.from_email)) return json(400, { error: 'This store has no sender email. Set it in Settings > Receipts.' });
    const ex = await getExtras(d.store_id);
    const r = await sendMail(d.from_email, d.from_name || d.store_name, to, d.reply_to, branded(buildPackageEmail(d), ex), ex.attachments);
    await rpc('pos_mark_package_notice', { p_ids: ids, p_to: to, p_ok: r.ok, p_error: r.ok ? null : r.error });
    return r.ok ? json(200, { ok: true, id: r.id, to }) : json(502, { error: 'Email not sent: ' + r.error });
  }

  if (!body.ticket_id) return json(400, { error: 'Missing ticket' });

  const res = await rpc('pos_receipt_data', { p_ticket: body.ticket_id });
  if (!res.ok) {
    const e = await res.json().catch(() => ({})) as { message?: string; code?: string };
    const m = e.message || `database error ${res.status}`;
    if (e.code === 'PGRST202' || /Could not find the function/i.test(m)) return json(500, { error: 'The receipts database update is missing. Run 07_counter_receipts.sql in Supabase.' });
    return json(res.status === 401 ? 401 : 400, { error: /Ticket not found/i.test(m) ? 'Ticket not found, or you can’t see it' : m });
  }
  const r = await res.json() as Receipt;

  const to = String(body.to || r.customer_email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(to)) return json(400, { error: 'No valid customer email for this sale' });
  if (!r.from_email || !EMAIL_RE.test(r.from_email)) return json(400, { error: 'This store has no sender email. Set it in Settings > Receipts.' });

  const ex = await getExtras(r.store_id, true);
  const sent = await sendMail(r.from_email, r.from_name || r.store_name || '', to, r.reply_to, branded(buildEmail(r), ex), ex.attachments);
  await rpc('pos_mark_receipt', { p_ticket: r.id, p_to: to, p_ok: sent.ok, p_error: sent.ok ? null : sent.error });
  return sent.ok ? json(200, { ok: true, id: sent.id, to }) : json(502, { error: 'Email not sent: ' + sent.error });
}

if (Deno.env.get('SHIPDESK_TEST') !== '1') {
  Deno.serve((req) => handle(req, {
    url: Deno.env.get('SUPABASE_URL') ?? '',
    key: Deno.env.get('SUPABASE_ANON_KEY') ?? '',
    resendKey: Deno.env.get('RESEND_API_KEY') ?? '',
  }));
}
