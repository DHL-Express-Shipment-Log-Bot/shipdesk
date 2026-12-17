// send-dropoff-receipt: Supabase Edge Function (Deno)
//
// Emails a DHL drop-off receipt from the store's own address (same sender, Perks QR code, review button and
// social links as the delivery emails). Called by ShipDesk with the signed-in user's login, so the store
// settings and shipments are only read if that user can see the store.
// Secret needed: RESEND_API_KEY (the same one the other email functions use).

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/;
function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}
export function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

// ---------------------------------------------------------------------------
// Receipt extras: Perks QR code (an inline PNG image), social links, a message
// ---------------------------------------------------------------------------
export type Extras = { perks_url: string | null; perks_text: string | null; facebook: string | null; instagram: string | null; tiktok: string | null; message: string | null;
  brand_color?: string | null; brand_header?: string | null; logo_url?: string | null };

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
type Attachment = { filename: string; content: string; content_id: string };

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
export async function extrasBlock(x: Extras | null) {
  const empty = { html: '', text: '', attachments: [] as Attachment[] };
  if (!x) return empty;
  const perks = safeUrl(x.perks_url), attachments: Attachment[] = [];
  let html = '', text = '';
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

const LEGAL = [
  `When shipping, several regulations & policies must be observed. Therefore, DHL reserves the right to physically inspect any item tendered for carriage. Shipments lodged by our cash or credit card paying customers require 100% physical inspection. This policy is aligned with the legal and regulatory requirements of numerous governments and other regulatory authorities for the express delivery industry to ensure only legitimate shipments are processed. Shipments may also be subject to other security control methods deemed necessary, such as Sniffer Dogs or X-ray without prior notice to the Shipper, Consignee and/or Payer.`,
  `Please note: Items sent as gifts (Birthdays, Festive or Seasonal Celebrations etc.) are also subject to the same inspection(s) as noted above. Shippers are therefore advised not to wrap gifts or seal shipments upon tendering. We apologize for any inconvenience and thank you for your understanding and cooperation.`,
];

export function trackingUrl(awb: string) { return 'https://www.dhl.com/us-en/home/tracking.html?tracking-id=' + encodeURIComponent(awb); }

export type DropoffInput = { storeName: string; address: string; dateText: string; timeText: string; awbs: string[]; customer: string };

// Same look as the delivery email: yellow header, red store name, red buttons.
export function buildDropoffEmail(d: DropoffInput, extras: { html: string; text: string } | null) {
  const n = d.awbs.length, first = (d.customer || '').trim().split(/\s+/)[0] || '';
  const subject = `Your DHL drop-off receipt${d.dateText ? ' (' + d.dateText + ')' : ''}`;
  const awbRows = d.awbs.map((a) => `<tr><td style="padding:6px 0;border-top:1px solid #eee;font-family:monospace;font-size:14px;font-weight:700"><a href="${esc(trackingUrl(a))}" style="color:#d71736;text-decoration:none">${esc(a)}</a></td></tr>`).join('');
  const row = (l: string, v: string) => `<tr><td style="padding:3px 0;color:#6b7280;font-size:13px;width:110px;vertical-align:top">${l}</td><td style="padding:3px 0;font-size:14px">${v}</td></tr>`;
  const html = `<!DOCTYPE html>
<html><body style="margin:0;padding:0;background:#f4f4f5;">
<span style="display:none;max-height:0;overflow:hidden;opacity:0;">Your DHL drop-off receipt.</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:24px 12px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;color:#1a1a1a;">
<tr><td style="background:#ffcc00;padding:18px 24px;font-size:18px;font-weight:700;color:#d40511">${esc(d.storeName)}</td></tr>
<tr><td style="padding:28px 24px 8px;">
<p style="margin:0 0 4px;font-size:22px;font-weight:bold;">Drop-off receipt</p>
<p style="margin:0 0 18px;font-size:11px;font-weight:700;letter-spacing:.06em;color:#6b7280;">THIS IS NOT A SHIPPING LABEL</p>
<p style="margin:0 0 18px;font-size:15px;line-height:1.55;">${first ? 'Hi ' + esc(first) + ', thank' : 'Thank'} you for dropping off your ${n === 1 ? 'package' : 'packages'} with us. Keep this email as your receipt.</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 16px;">
${row('Location', esc(d.address))}${row('Date &amp; time', esc(d.dateText) + (d.timeText ? ' &nbsp;·&nbsp; ' + esc(d.timeText) : ''))}${row('Packages', String(n))}
</table>
<div style="font-size:12px;font-weight:700;color:#6b7280;text-transform:uppercase;letter-spacing:.05em;">Waybill number${n === 1 ? '' : 's'}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:4px 0 20px;">${awbRows}</table>
<p style="margin:0 0 24px;font-size:14px;line-height:1.55;color:#374151;">Tap a waybill number to track your shipment. Thank you for shipping with us.</p>
${extras ? extras.html : ''}
</td></tr>
<tr><td style="padding:14px 24px 20px;border-top:1px solid #e5e7eb;font-size:10px;line-height:1.5;color:#6b7280;">
${LEGAL.map((t) => '<p style="margin:0 0 8px">' + esc(t) + '</p>').join('')}
<p style="margin:8px 0 0"><strong>${esc(d.storeName)}</strong><br>Customer Service 1-800-225-5345 (1-800-CALL-DHL)</p></td></tr>
</table>
</td></tr></table>
</body></html>`;
  const text = [
    d.storeName, 'DHL EXPRESS DROP-OFF RECEIPT', 'THIS IS NOT A SHIPPING LABEL', '',
    d.address, `Date: ${d.dateText}${d.timeText ? '  Time: ' + d.timeText : ''}`, `Packages: ${n}`,
    `Waybill number${n === 1 ? '' : 's'}:`, ...d.awbs.map((a, i) => `${i + 1}. ${a}  ${trackingUrl(a)}`), '',
    ...(extras && extras.text ? [extras.text, ''] : []),
    ...LEGAL, '', 'Thank you for shipping with us.', 'Customer Service 1-800-225-5345 (1-800-CALL-DHL)',
  ].join('\n');
  return { subject, html, text };
}

type Settings = Record<string, string>;

async function buildExtras(c: Settings, doFetch: typeof fetch) {
  const x: Extras = {
    perks_url: c.receipt_perks_url || null, perks_text: c.receipt_perks_text || null, facebook: null, instagram: null, tiktok: null, message: null,
    brand_color: c.brand_color || null, brand_header: c.brand_header || null, logo_url: c.brand_logo_url || null,
  };
  const out = { html: '', text: '', attachments: [] as Attachment[], brand: x as Extras | null, hasLogo: false };
  try {
    const block = await extrasBlock(x);
    const bc = x.brand_color && HEX.test(x.brand_color) ? buttonColor(x.brand_color) : '#d71736';
    const review = safeUrl(c.receipt_review_url || c.delivery_review_url || null);
    const pill = (nm: string, u: string) => `<a href="${esc(u)}" style="display:inline-block;margin:0 4px;padding:6px 12px;border:1px solid #ddd;border-radius:16px;color:#111;text-decoration:none;font-weight:700">${nm}</a>`;
    const socials = ([['Instagram', safeUrl(c.delivery_instagram || c.receipt_instagram || null)], ['Facebook', safeUrl(c.delivery_facebook || c.receipt_facebook || null)]] as [string, string | null][]).filter(([, u]) => u) as [string, string][];
    let html = block.html, text = block.text;
    if (review) {
      html += `<div style="text-align:center;margin-top:22px"><div style="font-size:20px;letter-spacing:3px;color:#f5a623">&#9733;&#9733;&#9733;&#9733;&#9733;</div>` +
        `<div style="font-size:15px;font-weight:700;margin-top:4px">Please leave us a 5-Star Review.</div><div style="font-size:13px;color:#555;margin-top:2px">It helps more than you know.</div>` +
        `<a href="${esc(review)}" style="display:inline-block;margin-top:10px;padding:10px 22px;background:${bc};color:#fff;font-weight:700;text-decoration:none;border-radius:8px">Leave a 5-Star Review</a></div>`;
      text += `\n\nPlease leave us a 5-Star Review. It helps more than you know: ${review}`;
    }
    if (socials.length) {
      html += `<div style="text-align:center;margin:22px 0 8px;font-size:14px;color:#444">Follow us on social media for updates and specials.<div style="margin-top:8px">${socials.map(([nm, u]) => pill(nm, u)).join('')}</div></div>`;
      text += '\n\nFollow us on social media for updates and specials: ' + socials.map(([nm, u]) => `${nm} ${u}`).join(' · ');
    }
    out.html = html; out.text = text; out.attachments = block.attachments;
    if (x.logo_url && /^https:\/\/\S+$/i.test(x.logo_url)) {
      const img = await doFetch(x.logo_url);
      const type = img.headers.get('content-type') || '';
      if (img.ok && /^image\/(png|jpeg|gif)/.test(type)) {
        const bytes = new Uint8Array(await img.arrayBuffer());
        if (bytes.length < 500000) {
          let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          out.attachments.push({ filename: 'logo.' + (type.includes('png') ? 'png' : type.includes('gif') ? 'gif' : 'jpg'), content: btoa(bin), content_id: 'store-logo' });
          out.hasLogo = true;
        }
      }
    }
  } catch (e) { console.error('extras failed', String((e as Error)?.message || e)); }
  return out;
}

// deno-lint-ignore no-explicit-any
export async function handle(req: Request, env: { sb: any; resendKey: string }, doFetch: typeof fetch = fetch): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json(405, { error: 'Use POST' });
  if (!env.resendKey) return json(500, { error: 'Email is not set up yet: add the RESEND_API_KEY secret in Supabase.' });
  let b: { store_id?: string; awbs?: string[]; customer?: string; email?: string; log_date?: string };
  try { b = await req.json(); } catch { return json(400, { error: 'Bad request' }); }
  const storeId = String(b.store_id || '');
  const awbs = (Array.isArray(b.awbs) ? b.awbs : []).map((a) => String(a).trim()).filter(Boolean).slice(0, 30);
  const to = String(b.email || '').trim().toLowerCase();
  if (!storeId || !awbs.length) return json(400, { error: 'Missing store or waybill numbers' });
  if (!EMAIL_RE.test(to)) return json(400, { error: 'This customer has no valid email address' });

  // Everything below is read as the signed-in user, so it only works for stores they can see.
  const { data: setRows } = await env.sb.from('pos_store_settings').select('settings').eq('store_id', storeId).limit(1);
  const c = ((setRows && setRows[0] && setRows[0].settings) || {}) as Settings;
  const { data: shipRows } = await env.sb.from('shipment_logs').select('awb').eq('store_id', storeId).in('awb', awbs);
  const found = new Set((shipRows || []).map((r: { awb: string }) => r.awb));
  if (!awbs.every((a) => found.has(a))) return json(403, { error: 'Those waybills were not found for this store, or you cannot see them.' });
  const fromEmail = (c.receipt_from_email || '').trim();
  if (!EMAIL_RE.test(fromEmail)) return json(400, { error: 'This store has no sender email set (ShipDesk Counter > Settings > Receipts).' });
  const { data: stRows } = await env.sb.from('stores').select('name,address,location,timezone').eq('id', storeId).limit(1);
  const st = (stRows && stRows[0]) || {};
  const fromName = (c.receipt_from_name || st.name || 'DHL Express').replace(/["<>\r\n]/g, '');

  const tz = st.timezone || 'America/Denver';
  const now = new Date();
  const parts = String(b.log_date || '').split('-');
  const dateText = parts.length === 3 ? new Date(Date.UTC(+parts[0], +parts[1] - 1, +parts[2], 12)).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
    : now.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: tz });
  const timeText = now.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: tz });

  const ex = await buildExtras(c, doFetch);
  const mail = buildDropoffEmail({ storeName: fromName, address: st.address || st.location || '', dateText, timeText, awbs, customer: String(b.customer || '') }, { html: ex.html, text: ex.text });
  const html = brandHeader(mail.html, ex.brand, ex.hasLogo);
  const res = await doFetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.resendKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: `${fromName} <${fromEmail}>`, to: [to], reply_to: (c.receipt_reply_to || '').trim() || fromEmail, subject: mail.subject, html, text: mail.text, ...(ex.attachments.length ? { attachments: ex.attachments } : {}) }),
  });
  const out = await res.json().catch(() => ({}));
  return res.ok ? json(200, { ok: true, to, id: out.id }) : json(502, { error: 'Email not sent: ' + String((out && (out.message || out.error)) || 'Resend error ' + res.status) });
}

if (Deno.env.get('SHIPDESK_TEST') !== '1') {
  Deno.serve(async (req: Request) => {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
    const auth = req.headers.get('Authorization');
    if (!auth) return json(401, { error: 'Sign in first' });
    const { createClient } = await import('npm:@supabase/supabase-js@2');
    const sb = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_ANON_KEY') ?? '', { global: { headers: { Authorization: auth } } });
    return handle(req, { sb, resendKey: Deno.env.get('RESEND_API_KEY') ?? '' });
  });
}
