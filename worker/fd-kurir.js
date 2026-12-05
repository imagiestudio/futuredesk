// fd-kurir · Cloudflare Worker untuk Futures Desk
// Endpoint:
//   /cek?coin=ALGO   → berita koin 48 jam + kalender makro + usulan status
//   /debug           → status tiap sumber (buat cek mana yang jalan)
// Tanpa token. Cache 2 menit.

const FEEDS = {
  coindesk: 'https://www.coindesk.com/arc/outboundfeeds/rss/',
  cointelegraph: 'https://cointelegraph.com/rss',
  decrypt: 'https://decrypt.co/feed',
  theblock: 'https://www.theblock.co/rss.xml',
};
const MACRO = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';

const KW = {
  veto: /\b(hack(ed|er)?|exploit(ed)?|drain(ed)?|delist(s|ed|ing)?|depeg(ged)?|sued|lawsuit|charges?|suspend(s|ed)?|halt(s|ed)?)\b/i,
  short: /\b(unlock(s|ing)?|vesting|outflows?)\b/i,
  long: /\b(listing|lists on|will list|partner(s|ship)? with|etf|approv(al|es|ed)|mainnet|upgrade|inflows?|integrat(es|ion))\b/i,
};

const H = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json; charset=utf-8' };
const json = (o, s = 200) => new Response(JSON.stringify(o, null, 2), { status: s, headers: { ...H, 'Cache-Control': 'public, max-age=120' } });
const UA = { 'User-Agent': 'Mozilla/5.0 (fd-kurir; +https://imagiestudio.github.io/futuredesk/)' };

function parseRss(xml) {
  const out = [];
  const items = xml.match(/<item[\s\S]*?<\/item>/gi) || [];
  const get = (s, tag) => {
    const m = s.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
    if (!m) return '';
    return m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#8217;|&#039;|&apos;/g, "'").replace(/&quot;|&#8220;|&#8221;/g, '"').trim();
  };
  for (const it of items) {
    const t = get(it, 'title'), link = get(it, 'link'), d = Date.parse(get(it, 'pubDate'));
    if (t) out.push({ t, link, ts: isNaN(d) ? null : d });
  }
  return out;
}

async function getFeed(name, url) {
  try {
    const r = await fetch(url, { headers: UA, cf: { cacheTtl: 120 } });
    if (!r.ok) return { name, ok: false, err: 'HTTP ' + r.status, items: [] };
    const items = parseRss(await r.text());
    return { name, ok: items.length > 0, err: items.length ? '' : 'kosong', items };
  } catch (e) { return { name, ok: false, err: String(e.message || e), items: [] }; }
}

async function coinName(sym) {
  try {
    const r = await fetch('https://api.coingecko.com/api/v3/search?query=' + encodeURIComponent(sym), { headers: UA, cf: { cacheTtl: 86400 } });
    if (!r.ok) return null;
    const j = await r.json();
    const c = (j.coins || []).find(x => (x.symbol || '').toUpperCase() === sym);
    return c ? c.name : null;
  } catch { return null; }
}

// --- Kalender makro: ForexFactory → cadangan The Fed (resmi) + BLS (CPI/NFP) ---
function nthSunday(y, m, n) { const d = new Date(Date.UTC(y, m, 1)); const first = (7 - d.getUTCDay()) % 7 + 1; return first + (n - 1) * 7; }
function etToUtc(y, mo, d, h, mi) { // mo 0-based; EDT (UTC-4) dari Minggu ke-2 Maret s/d Minggu ke-1 Nov, selain itu EST (UTC-5)
  const start = Date.UTC(y, 2, nthSunday(y, 2, 2), 7), end = Date.UTC(y, 10, nthSunday(y, 10, 1), 6);
  const guess = Date.UTC(y, mo, d, h + 5, mi);
  return guess >= start && guess < end ? guess - 3600e3 : guess;
}
const HIGH_FED = /^(FOMC (Meeting|Press Conference|Statement)|(Speech|Testimony|Discussion) - (Chair|Chairman|Chairwoman) )/i;
async function fedMacro() {
  const r = await fetch('https://www.federalreserve.gov/json/calendar.json', { headers: UA, cf: { cacheTtl: 3600 } });
  if (!r.ok) throw new Error('Fed HTTP ' + r.status);
  const j = JSON.parse((await r.text()).replace(/^\uFEFF/, ''));
  const out = [];
  for (const e of j.events || []) {
    if (!HIGH_FED.test(e.title || '')) continue;
    const [y, m] = (e.month || '').split('-').map(Number); if (!y) continue;
    const tm = (e.time || '').match(/(\d+):(\d+)\s*([ap])/i); let h = 14, mi = 0;
    if (tm) { h = +tm[1] % 12 + (tm[3].toLowerCase() === 'p' ? 12 : 0); mi = +tm[2]; }
    for (const d of String(e.days || '').split(',').map(x => parseInt(x)).filter(Boolean)) out.push({ t: e.title, ts: etToUtc(y, m - 1, d, h, mi), src: 'fed' });
  }
  return out;
}
const HIGH_BLS = /(Consumer Price Index|Employment Situation|Producer Price Index|Job Openings)/i;
async function blsMacro() {
  const r = await fetch('https://www.bls.gov/schedule/news_release/bls.ics', { headers: { ...UA, 'Accept': 'text/calendar' }, cf: { cacheTtl: 21600 } });
  if (!r.ok) throw new Error('BLS HTTP ' + r.status);
  const ics = await r.text(), out = [];
  for (const ev of ics.split('BEGIN:VEVENT').slice(1)) {
    const sum = (ev.match(/SUMMARY[^:]*:(.*)/) || [])[1] || '';
    if (!HIGH_BLS.test(sum)) continue;
    const dt = ev.match(/DTSTART[^:]*:(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?/);
    if (!dt) continue;
    const [, Y, M, D, hh, mm, , z] = dt;
    const ts = z ? Date.UTC(+Y, +M - 1, +D, +hh, +mm) : etToUtc(+Y, +M - 1, +D, +hh, +mm);
    out.push({ t: sum.trim(), ts, src: 'bls' });
  }
  return out;
}
async function getMacro() {
  const now = Date.now(), win = e => !isNaN(e.ts) && e.ts > now - 2 * 3600e3 && e.ts < now + 48 * 3600e3;
  const status = {};
  let items = [];
  try {
    const r = await fetch(MACRO, { headers: UA, cf: { cacheTtl: 900 } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    items = j.filter(e => e.country === 'USD' && e.impact === 'High').map(e => ({ t: e.title, ts: Date.parse(e.date), src: 'ff' }));
    status.ff = 'ok';
  } catch (e) { status.ff = 'gagal: ' + e.message; }
  if (!items.length) {
    const [fed, bls] = await Promise.allSettled([fedMacro(), blsMacro()]);
    status.fed = fed.status === 'fulfilled' ? 'ok (' + fed.value.length + ')' : 'gagal: ' + fed.reason.message;
    status.bls = bls.status === 'fulfilled' ? 'ok (' + bls.value.length + ')' : 'gagal: ' + bls.reason.message;
    items = [...(fed.value || []), ...(bls.value || [])];
  }
  const ok = Object.values(status).some(v => v.startsWith('ok'));
  return { ok, err: JSON.stringify(status), status, items: items.filter(win).sort((a, b) => a.ts - b.ts) };
}

const wib = ts => new Date(ts + 7 * 3600e3).toISOString().slice(0, 16).replace('T', ' ') + ' WIB';
const ago = ts => { const m = Math.round((Date.now() - ts) / 6e4); return m < 60 ? m + 'm lalu' : Math.round(m / 60) + 'j lalu'; };

async function cek(sym) {
  sym = sym.toUpperCase().replace(/USDT$/, '');
  const [name, macro, ...feeds] = await Promise.all([coinName(sym), getMacro(), ...Object.entries(FEEDS).map(([n, u]) => getFeed(n, u))]);
  const words = [sym, name].filter(Boolean).filter(w => w.length >= 3 || w === name);
  const re = new RegExp('\\b(' + words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')\\b', 'i');
  const since = Date.now() - 48 * 3600e3;
  const seen = new Set(), hits = [];
  for (const f of feeds) for (const it of f.items) {
    if (!it.ts || it.ts < since || !re.test(it.t)) continue;
    const key = it.t.toLowerCase().slice(0, 60); if (seen.has(key)) continue; seen.add(key);
    const tag = KW.veto.test(it.t) ? 'veto' : KW.short.test(it.t) ? 'short' : KW.long.test(it.t) ? 'long' : '';
    hits.push({ t: it.t, src: f.name, link: it.link, ago: ago(it.ts), ts: it.ts, tag });
  }
  hits.sort((a, b) => b.ts - a.ts);
  // usulan status
  const now = Date.now();
  const macroSoon = macro.items.filter(e => e.ts > now - 30 * 6e4 && e.ts < now + 4 * 3600e3);
  const tags = new Set(hits.map(h => h.tag).filter(Boolean));
  let status = 'aman', reason = 'tidak ada berita material 48 jam';
  if (tags.has('veto')) { status = 'veto'; reason = 'ada kata kunci risiko (hack/delist/depeg/hukum)'; }
  else if (tags.has('long') && tags.has('short')) { status = 'cek'; reason = 'sinyal campur, cek manual'; }
  else if (tags.has('long')) { status = 'long'; reason = 'ada katalis positif'; }
  else if (tags.has('short')) { status = 'short'; reason = 'ada unlock/outflow'; }
  else if (hits.length) { status = 'aman'; reason = hits.length + ' berita tanpa kata kunci penting'; }
  if (macroSoon.length && status !== 'veto') { status = 'makro'; reason = 'rilis makro ≤4 jam: ' + macroSoon.map(e => e.t).join(', '); }
  return {
    coin: sym, name, status, reason,
    items: hits.slice(0, 6).map(({ ts, ...h }) => h),
    macro: macro.items.slice(0, 6).map(e => ({ t: e.t, wib: wib(e.ts), src: e.src })),
    sources: Object.fromEntries([...feeds.map(f => [f.name, f.ok ? 'ok (' + f.items.length + ')' : 'gagal: ' + f.err]), ...Object.entries(macro.status).map(([k, v]) => ['makro_' + k, v]), ['nama_koin', name ? 'ok' : 'tidak ketemu']]),
    waktu: wib(Date.now()),
  };
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: { ...H, 'Access-Control-Allow-Methods': 'GET' } });
    const cache = caches.default, ck = new Request(url.toString());
    const hit = await cache.match(ck); if (hit) return hit;
    let res;
    if (url.pathname === '/cek') {
      const c = url.searchParams.get('coin');
      if (!c || !/^[A-Z0-9]{2,15}$/i.test(c)) return json({ error: 'pakai /cek?coin=ALGO' }, 400);
      res = json(await cek(c));
    } else if (url.pathname === '/debug') {
      const d = await cek('BTC');
      const fed = await fedMacro().catch(e => []);
      res = json({ sources: d.sources, contoh_berita_btc: d.items.slice(0, 3), macro_48jam: d.macro, fed_10hari: fed.filter(e => e.ts > Date.now() && e.ts < Date.now() + 10 * 864e5).map(e => ({ t: e.t, wib: wib(e.ts) })) });
    } else {
      res = json({ ok: true, pakai: ['/cek?coin=ALGO', '/debug'] });
    }
    ctx.waitUntil(cache.put(ck, res.clone()));
    return res;
  },
};
