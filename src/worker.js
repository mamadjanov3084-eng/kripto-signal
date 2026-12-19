// Kripto signal paneli — Cloudflare Worker.
// Serves the page from ./public and one API route:
//   GET /api/ai?coins=BTC,ETH,...  → latest crypto headlines (RSS) + DeepSeek's per-coin news assessment.
// The DeepSeek key lives only in the Worker secret DEEPSEEK_API_KEY, never in the page.

const FEEDS = [
  ['CoinDesk', 'https://www.coindesk.com/arc/outboundfeeds/rss/'],
  ['Cointelegraph', 'https://cointelegraph.com/rss'],
  ['Decrypt', 'https://decrypt.co/feed'],
  ['The Block', 'https://www.theblock.co/rss.xml'],
  ['Bitcoin Magazine', 'https://bitcoinmagazine.com/.rss/full/'],
];
const MAX_NEWS = 40;
const MAX_AI_CALLS_PER_HOUR = 40; // per running instance; protects the DeepSeek balance
const mem = new Map();            // in-memory cache: key -> {at, body}
let calls = {hour: 0, n: 0};

const json = (obj, status = 200, extra = {}) => new Response(JSON.stringify(obj), {
  status,
  headers: {'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'cache-control': 'no-store', ...extra},
});

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === '/api/ai') return aiRoute(env, ctx, url);
    if (url.pathname === '/api/macro') return macroRoute(ctx);
    if (url.pathname === '/api/health') return json({ok: true, ai: !!env.DEEPSEEK_API_KEY, at: new Date().toISOString()});
    return env.ASSETS.fetch(req);
  },
};

async function aiRoute(env, ctx, url) {
  const coins = [...new Set(String(url.searchParams.get('coins') || '').toUpperCase().split(',').map(s => s.trim()).filter(s => /^[A-Z0-9]{1,12}$/.test(s)))].slice(0, 60).sort();
  const hour = Math.floor(Date.now() / 3600000);
  const key = `${hour}|${coins.join(',')}`;

  const hit = mem.get(key);
  if (hit) return json(hit, 200, {'x-cache': 'mem'});
  const cacheReq = new Request(`https://kripto-signal.cache/ai-v3/${hour}/${await sha(coins.join(','))}`);
  try { const c = await caches.default.match(cacheReq); if (c) { const body = await c.json(); if (body.summary_uz || Object.keys(body.coins || {}).length) { mem.set(key, body); return json(body, 200, {'x-cache': 'edge'}); } } } catch {}

  const news = await loadNews();
  let body = {ok: true, ai: false, at: new Date().toISOString(), news, coins: {}, market: 0, summary_uz: ''};

  if (!env.DEEPSEEK_API_KEY) body.reason = 'DEEPSEEK_API_KEY sozlanmagan';
  else if (!news.length) body.reason = 'Yangiliklar olinmadi';
  else {
    if (calls.hour !== hour) calls = {hour, n: 0};
    if (calls.n >= MAX_AI_CALLS_PER_HOUR) body.reason = 'Soatlik AI so\'rovlar chegarasi';
    else {
      calls.n++;
      try { Object.assign(body, await askDeepSeek(env, coins, news), {ai: true}); }
      catch (e) { body.reason = 'DeepSeek xatosi: ' + String(e?.message || e).slice(0, 200); }
    }
  }

  if (body.ai) {
    mem.set(key, body);
    for (const k of mem.keys()) if (!k.startsWith(hour + '|')) mem.delete(k);
    try { ctx.waitUntil(caches.default.put(cacheReq, new Response(JSON.stringify(body), {headers: {'content-type': 'application/json', 'cache-control': 'max-age=3600'}}))); } catch {}
  }
  return json(body);
}

async function sha(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('');
}

/* ---------- news from RSS ---------- */
async function loadNews() {
  const res = await Promise.allSettled(FEEDS.map(([name, u]) => fetchText(u).then(x => parseRss(x, name))));
  const all = res.flatMap(r => r.status === 'fulfilled' ? r.value : []);
  const now = Date.now() / 1000, seen = new Set(), out = [];
  for (const n of all.sort((a, b) => b.ts - a.ts)) {
    if (now - n.ts > 36 * 3600 || n.ts > now + 600) continue;
    const k = n.title.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 60);
    if (seen.has(k)) continue; seen.add(k); out.push(n);
    if (out.length >= MAX_NEWS) break;
  }
  return out;
}
async function fetchText(u) {
  const c = new AbortController(), t = setTimeout(() => c.abort(), 8000);
  try {
    const r = await fetch(u, {signal: c.signal, headers: {'user-agent': 'Mozilla/5.0 (compatible; KriptoSignal/1.0)', accept: 'application/rss+xml, application/xml, text/xml'}});
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.text();
  } finally { clearTimeout(t); }
}
const tag = (s, t) => { const m = s.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`, 'i')); return m ? m[1].replace(/^\s*<!\[CDATA\[/, '').replace(/\]\]>\s*$/, '').trim() : ''; };
const unent = s => s.replace(/<[^>]+>/g, '').replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d)).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
  .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
function parseRss(xml, source) {
  const items = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || [];
  return items.slice(0, 30).map(it => {
    const title = unent(tag(it, 'title')), link = unent(tag(it, 'link')) || unent(tag(it, 'guid'));
    const ts = Math.floor(Date.parse(tag(it, 'pubDate') || tag(it, 'dc:date')) / 1000);
    return {title, url: /^https?:\/\//.test(link) ? link : '', source, ts};
  }).filter(n => n.title && n.ts > 0);
}

/* ---------- DeepSeek ---------- */
async function askDeepSeek(env, coins, news) {
  const lines = news.map((n, i) => `${i}. [${n.source}, ${new Date(n.ts * 1000).toISOString().slice(0, 16)}Z] ${n.title}`).join('\n');
  const sys = 'You are a careful crypto market analyst. You judge only from the given headlines; you never invent facts. Output strict JSON.';
  const user = `Coins we track: ${coins.join(', ') || 'BTC, ETH'}.

Latest crypto news headlines (index. [source, UTC time] title):
${lines}

Tasks:
1. For each tracked coin that these headlines clearly concern (directly, or via its ecosystem, ETF, regulation, hack, listing, unlock), estimate the likely effect on that coin's price over the next 24 hours as a score from -1 (strongly negative) to 1 (strongly positive). Leave out coins with no relevant news. Do not give every coin the same market-wide score.
2. "market": the overall effect of the news on the whole crypto market over the next 24 hours, -1 to 1.
3. "summary_uz": 2-3 short sentences in Uzbek (Latin script) on the most important news today and what it may mean for the market. Plain words, no hype.
4. "headlines": sentiment of each headline index for prices: 1 positive, -1 negative, 0 neutral.

Answer with JSON only, exactly this shape:
{"coins":{"SYM":{"s":0.4,"r_uz":"Uzbek reason, max 12 words"}},"market":0.1,"summary_uz":"...","headlines":{"0":1,"1":0}}`;
  const models = [env.DEEPSEEK_MODEL || 'deepseek-v4-flash', 'deepseek-chat', 'deepseek-v4-pro'];
  let lastErr;
  for (const model of [...new Set(models)]) {
    const c = new AbortController(), t = setTimeout(() => c.abort(), 45000);
    try {
      const r = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST', signal: c.signal,
        headers: {'content-type': 'application/json', authorization: 'Bearer ' + env.DEEPSEEK_API_KEY},
        body: JSON.stringify({model, temperature: 0.2, max_tokens: 6000, response_format: {type: 'json_object'}, messages: [{role: 'system', content: sys}, {role: 'user', content: user}]}),
      });
      if (!r.ok) { lastErr = new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 150)}`); if (r.status === 400 || r.status === 404) continue; throw lastErr; }
      const j = await r.json(), ch = j.choices?.[0] || {};
      const raw = String(ch.message?.content || '').replace(/^\s*```(?:json)?/i, '').replace(/```\s*$/, '').trim();
      let out = null;
      try { out = JSON.parse(raw); } catch { const m = raw.match(/\{[\s\S]*\}/); if (m) try { out = JSON.parse(m[0]); } catch {} }
      const res = out ? clean(out, coins, news, model) : null;
      if (!res || (!res.summary_uz && !Object.keys(res.coins).length)) {
        lastErr = new Error(`${model}: bo'sh javob (finish=${ch.finish_reason || '?'}, ${raw.slice(0, 120) || 'matn yo\'q'})`);
        continue;
      }
      return res;
    } catch (e) { lastErr = e; if (e?.name === 'AbortError') throw new Error('DeepSeek javob bermadi (45 s)'); }
    finally { clearTimeout(t); }
  }
  throw lastErr || new Error('noma\'lum xato');
}
function clean(o, coins, news, model) {
  const num = x => Math.max(-1, Math.min(1, Number(x) || 0));
  const str = (x, n) => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  const cs = {};
  for (const [k, v] of Object.entries(o.coins || {})) {
    const K = k.toUpperCase();
    if (coins.length && !coins.includes(K)) continue;
    const s = num(v?.s); if (!s) continue;
    cs[K] = {s: Math.round(s * 100) / 100, r: str(v?.r_uz ?? v?.r, 140)};
  }
  const hs = o.headlines || {};
  news.forEach((n, i) => { const s = Math.sign(num(hs[i] ?? hs[String(i)])); if (s) n.s = s; });
  const sum = o.summary_uz ?? o.summary ?? o.xulosa ?? o.summaryUz ?? o.market_summary ?? '';
  return {coins: cs, market: Math.round(num(typeof o.market === 'object' ? o.market?.s ?? o.market?.score : o.market) * 100) / 100, summary_uz: str(typeof sum === 'string' ? sum : sum?.text, 600), model};
}

/* ---------- /api/macro: multi-year daily data for the market-direction model ----------
   BTC daily candles (Coinbase Exchange, public), S&P 500 and broad dollar index (FRED, St. Louis Fed),
   Fear & Greed index full history (alternative.me). Cached for 6 hours. */
let macroMem = null;
async function macroRoute(ctx) {
  const slot = Math.floor(Date.now() / (6 * 3600e3));
  if (macroMem?.slot === slot) return json(macroMem.body, 200, {'x-cache': 'mem'});
  const cacheReq = new Request(`https://kripto-signal.cache/macro-v3/${slot}`);
  try { const c = await caches.default.match(cacheReq); if (c) { const body = await c.json(); macroMem = {slot, body}; return json(body, 200, {'x-cache': 'edge'}); } } catch {}
  const [btc, spx, dxy, fng] = await Promise.allSettled([btcDaily(2400), fred('SP500'), fred('DTWEXBGS'), fngAll()]);
  const body = {ok: true, at: new Date().toISOString(),
    btc: btc.status === 'fulfilled' ? btc.value : [], spx: spx.status === 'fulfilled' ? spx.value : [],
    dxy: dxy.status === 'fulfilled' ? dxy.value : [], fng: fng.status === 'fulfilled' ? fng.value : [],
    errors: [['btc', btc], ['spx', spx], ['dxy', dxy], ['fng', fng]].filter(([, r]) => r.status !== 'fulfilled').map(([k, r]) => k + ': ' + String(r.reason?.message || r.reason).slice(0, 120))};
  if (body.btc.length > 400) {
    macroMem = {slot, body};
    try { ctx.waitUntil(caches.default.put(cacheReq, new Response(JSON.stringify(body), {headers: {'content-type': 'application/json', 'cache-control': 'max-age=21600'}}))); } catch {}
  }
  return json(body);
}
const DAY = 86400;
const UA = {'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36', accept: 'application/json, text/csv, */*'};
const wait = ms => new Promise(r => setTimeout(r, ms));
async function getJ(u, tries = 3) {
  for (let k = 0; ; k++) {
    const r = await fetch(u, {headers: UA});
    if (r.ok) return r.json();
    if ((r.status === 429 || r.status >= 500) && k < tries - 1) { await wait(1500 * (k + 1)); continue; }
    throw new Error('HTTP ' + r.status + ' ' + u.split('?')[0]);
  }
}
/* BTC daily closes: Coinbase (paged), else Kraken (720 days), else Bitstamp (paged) */
async function btcDaily(days) {
  const errs = []; let best = [];
  for (const src of [coinbaseDaily, bitstampDaily, krakenDaily]) {   /* keep the longest history; stop once a source gives 4+ years */
    try { const r = await src(days); if (r.length > best.length) best = r; if (r.length >= 1500) return r; errs.push(src.name + ': ' + r.length + ' kun'); } catch (e) { errs.push(src.name + ': ' + (e?.message || e)); }
  }
  if (best.length >= 300) return best;
  throw new Error(errs.join(' | '));
}
async function coinbaseDaily(days) {
  const now = Math.floor(Date.now() / 1000 / DAY) * DAY, out = new Map();
  for (let end = now; end > now - days * DAY; end -= 300 * DAY) {
    const start = end - 299 * DAY;
    const rows = await getJ(`https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=86400&start=${new Date(start * 1000).toISOString()}&end=${new Date(end * 1000).toISOString()}`);
    if (!Array.isArray(rows) || !rows.length) break;
    for (const r of rows) out.set(Math.floor(r[0] / DAY), [Math.floor(r[0] / DAY), +r[4], Math.round(+r[5])]);
    await wait(350);
  }
  return [...out.values()].sort((a, b) => a[0] - b[0]);
}
async function krakenDaily() {
  const j = await getJ('https://api.kraken.com/0/public/OHLC?pair=XBTUSD&interval=1440');
  const k = Object.keys(j?.result || {}).find(x => x !== 'last'), rows = j?.result?.[k] || [];
  return rows.map(r => [Math.floor(+r[0] / DAY), +r[4], Math.round(+r[6])]).filter(r => r[1] > 0);
}
async function bitstampDaily(days) {
  const now = Math.floor(Date.now() / 1000), out = new Map();
  for (let start = now - days * DAY; start < now; start += 1000 * DAY) {
    const j = await getJ(`https://www.bitstamp.net/api/v2/ohlc/btcusd/?step=86400&limit=1000&start=${start}`);
    for (const r of j?.data?.ohlc || []) out.set(Math.floor(+r.timestamp / DAY), [Math.floor(+r.timestamp / DAY), +r.close, Math.round(+r.volume)]);
    await wait(300);
  }
  return [...out.values()].filter(r => r[1] > 0).sort((a, b) => a[0] - b[0]);
}
/* S&P 500 / dollar index: FRED, else Yahoo Finance chart API */
async function fred(id) {
  const yahoo = {SP500: '%5EGSPC', DTWEXBGS: 'DX-Y.NYB'}[id];
  const errs = [];
  try {
    const r = await fetch(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}`, {headers: UA});
    if (!r.ok) throw new Error('FRED HTTP ' + r.status);
    const out = [];
    for (const line of (await r.text()).split('\n').slice(1)) {
      const [d, v] = line.trim().split(','); const x = +v;
      if (d && isFinite(x) && x > 0) out.push([Math.floor(Date.parse(d + 'T00:00:00Z') / 1000 / DAY), x]);
    }
    if (out.length >= 300) return out.slice(-3000);
    errs.push('FRED: kam');
  } catch (e) { errs.push(String(e?.message || e)); }
  try {
    const j = await getJ(`https://query1.finance.yahoo.com/v8/finance/chart/${yahoo}?range=10y&interval=1d`, 2);
    const res = j?.chart?.result?.[0], ts = res?.timestamp || [], cl = res?.indicators?.quote?.[0]?.close || [];
    const out = ts.map((t, i) => [Math.floor(t / DAY), +cl[i]]).filter(r => r[1] > 0);
    if (out.length >= 300) return out;
    errs.push('Yahoo: kam');
  } catch (e) { errs.push('Yahoo ' + String(e?.message || e)); }
  throw new Error(id + ': ' + errs.join(' | '));
}
async function fngAll() {
  const j = await getJ('https://api.alternative.me/fng/?limit=0&format=json');
  const out = (j?.data || []).map(x => [Math.floor(+x.timestamp / DAY), +x.value]).filter(x => isFinite(x[1]));
  if (out.length < 100) throw new Error('F&G: kam ma\'lumot');
  return out.sort((a, b) => a[0] - b[0]);
}
