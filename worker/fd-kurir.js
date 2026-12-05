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

async function getMacro() {
  try {
    const r = await fetch(MACRO, { headers: UA, cf: { cacheTtl: 900 } });
    if (!r.ok) return { ok: false, err: 'HTTP ' + r.status, items: [] };
    const j = await r.json();
    const now = Date.now();
    const items = j.filter(e => e.country === 'USD' && e.impact === 'High')
      .map(e => ({ t: e.title, ts: Date.parse(e.date) }))
      .filter(e => !isNaN(e.ts) && e.ts > now - 2 * 3600e3 && e.ts < now + 48 * 3600e3)
      .sort((a, b) => a.ts - b.ts);
    return { ok: true, err: '', items };
  } catch (e) { return { ok: false, err: String(e.message || e), items: [] }; }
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
    macro: macro.items.slice(0, 6).map(e => ({ t: e.t, wib: wib(e.ts) })),
    sources: Object.fromEntries([...feeds.map(f => [f.name, f.ok ? 'ok (' + f.items.length + ')' : 'gagal: ' + f.err]), ['macro', macro.ok ? 'ok' : 'gagal: ' + macro.err], ['nama_koin', name ? 'ok' : 'tidak ketemu']]),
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
      res = json({ sources: d.sources, contoh_berita_btc: d.items.slice(0, 3), macro: d.macro });
    } else {
      res = json({ ok: true, pakai: ['/cek?coin=ALGO', '/debug'] });
    }
    ctx.waitUntil(cache.put(ck, res.clone()));
    return res;
  },
};
