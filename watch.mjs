#!/usr/bin/env node
// Read-only risk watcher. Node 22, no packages. It never handles wallets, keys or trades.
import { readFile, writeFile } from 'node:fs/promises';

const SOL = 'So11111111111111111111111111111111111111112';
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const web = (host, ...path) => ['https:', '', host.join('.'), ...path].join('/');
const DEX = ['api', 'dexscreener', 'com'];
const RUG = ['api', 'rugcheck', 'xyz'];
const STOOQ = ['stooq', 'com'];
const YAHOO = ['query1', 'finance', 'yahoo', 'com'];
const YAHOO_PAGE = ['finance', 'yahoo', 'com'];
const NTFY = ['ntfy', 'sh'];

const ascii = (s) => String(s).replace(/[\u2013\u2014]/g, '-').replace(/[^\x20-\x7E]/g, '').trim();
const peso = (n) => '₱' + Math.round(n).toLocaleString('en-US');
const pct = (now, then) => (now / then - 1) * 100;
const positive = (n) => Number.isFinite(n) && n > 0;

async function get(url, type = 'json') {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'sol-risk-watcher/1.0 (read-only)', Accept: '*/*' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return type === 'json' ? res.json() : res.text();
}

// ---------- market data ----------
async function getPair(mint) {
  const pairs = await get(web(DEX, 'tokens', 'v1', 'solana', mint));
  const best = (Array.isArray(pairs) ? pairs : [])
    .filter((p) => p.baseToken?.address === mint && positive(Number(p.priceUsd)))
    .sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];
  if (!best) throw new Error('no live pair found');
  return best;
}

async function stooqPrice(symbol) {
  const csv = await get(web(STOOQ, 'q', 'l', '?s=' + encodeURIComponent(symbol) + '&f=sd2t2ohlcv&h&e=csv'), 'text');
  const [head, row] = csv.trim().split(/\r?\n/).map((l) => l.split(','));
  const close = Number(row?.[head.indexOf('Close')]);
  if (!head?.includes('Close') || !positive(close)) throw new Error('no usable quote');
  return close;
}

async function stockQuote(symbol) {
  const ticker = symbol.replace(/\.us$/i, '').toUpperCase();
  const isUs = /\.us$/i.test(symbol);
  try {
    const price = await stooqPrice(symbol);
    const link = isUs ? web(YAHOO_PAGE, 'quote', ticker) : web(STOOQ, 'q', '?s=' + encodeURIComponent(symbol));
    return { price, link };
  } catch (err) {
    if (!isUs) throw err;
    const data = await get(web(YAHOO, 'v8', 'finance', 'chart', encodeURIComponent(ticker)));
    const price = Number(data.chart?.result?.[0]?.meta?.regularMarketPrice);
    if (!positive(price)) throw new Error('no usable quote');
    return { price, link: web(YAHOO_PAGE, 'quote', ticker) };
  }
}

// ---------- safety rules ----------
function hasDelegate(node) {
  if (!node || typeof node !== 'object') return false;
  return Object.entries(node).some(([key, value]) => {
    if (/permanent_?delegate/i.test(key) && value) {
      const who = typeof value === 'object' ? value.delegate : value;
      return Boolean(who) && who !== '11111111111111111111111111111111';
    }
    return hasDelegate(value);
  });
}

function judgeMeme(pair, report, cfg) {
  const locks = [];
  const notes = [];
  const liquidity = Number(pair.liquidity?.usd ?? 0);
  if (liquidity < 1000) locks.push(`the trading pool is tiny, under $1,000 (about ${peso(1000 * cfg.phpPerUsd)})`);
  if (!report?.token || !Array.isArray(report.topHolders)) {
    return { status: locks.length ? 'AVOID' : 'SKIPPED', score: null, locks, notes: ['the safety report was not available, so nothing is confirmed'] };
  }

  const market = [...(report.markets ?? [])].sort(
    (a, b) => ((b.lp?.quoteUSD ?? 0) + (b.lp?.baseUSD ?? 0)) - ((a.lp?.quoteUSD ?? 0) + (a.lp?.baseUSD ?? 0)),
  )[0];
  const locked = market?.lp?.lpLockedPct ?? report.lpLockedPct;
  if (!Number.isFinite(locked)) locks.push('I could not confirm the pool funds are locked');
  else if (locked < 90) locks.push('the pool funds are not locked');

  const poolAccounts = new Set((report.markets ?? []).flatMap((m) => [m.pubkey, m.liquidityAAccount, m.liquidityBAccount]).filter(Boolean));
  const known = report.knownAccounts ?? {};
  const isPool = (h) => [h.address, h.owner].some((a) => poolAccounts.has(a) || /amm|pool|locker/i.test(known[a]?.type ?? ''));
  const holders = report.topHolders.filter((h) => !isPool(h)).sort((a, b) => b.pct - a.pct);
  const share = (n) => holders.slice(0, n).reduce((sum, h) => sum + (Number(h.pct) || 0), 0);

  const supply = Number(report.token.supply) / 10 ** Number(report.token.decimals);
  const price = Number(pair.priceUsd);
  const quoteUsd = Number(pair.liquidity?.quote) * (price / Number(pair.priceNative));
  const top5Usd = (share(5) / 100) * supply * price;
  if (!positive(quoteUsd) || !positive(top5Usd) && holders.length) locks.push('I could not compare the biggest wallets with the pool');
  else if (top5Usd > quoteUsd) locks.push('the five biggest wallets hold more value than the pool can pay out');

  let score = 100;
  const dock = (points, why) => { score -= points; notes.push(why); };
  if (report.token.mintAuthority ?? report.mintAuthority) dock(30, 'someone can still create more coins');
  if (report.tokenProgram === TOKEN_2022 && hasDelegate(report)) dock(30, 'someone can move or burn coins in any wallet');
  if (report.token.freezeAuthority ?? report.freezeAuthority) dock(25, 'someone can still freeze wallets');
  if (share(10) > 35) dock(15, `the ten biggest wallets hold ${share(10).toFixed(0)}%`);
  const creatorPct = (Number(report.creatorBalance ?? 0) / Number(report.token.supply)) * 100;
  if (creatorPct > 10) dock(10, `the creator still holds ${creatorPct.toFixed(0)}%`);
  score = Math.max(0, score);
  if (report.rugged) locks.push('it is flagged as already rugged');

  const status = locks.length ? 'AVOID' : score >= 80 ? 'SETUP VALID' : 'WAIT';
  return { status, score, locks, notes };
}

const judgeMajor = (pair) => {
  const calm = (pair.liquidity?.usd ?? 0) >= 1_000_000 && Math.abs(pair.priceChange?.h24 ?? 100) <= 8;
  return { status: calm ? 'STEADY' : 'WAIT', score: null, locks: [], notes: [] };
};

const SAYS = {
  'SETUP VALID': 'passes the safety checks right now (that is not a promise of safety)',
  STEADY: 'looks calm right now',
  WAIT: 'is worth waiting on',
  AVOID: 'fails a hard safety rule, so best to stay away',
  SKIPPED: 'could not be fully checked this time',
  WATCHING: 'is being watched',
};

// ---------- state and wording ----------
function moveText(price, from, words, cfg) {
  const change = pct(price, from);
  const left = cfg.paperStakePhp * (price / from) * (1 - cfg.roundTripFeePct / 100);
  const dir = Math.abs(change) < 0.5 ? 'about flat' : `${change > 0 ? 'up' : 'down'} ${Math.abs(change).toFixed(0)}%`;
  return `${words}, it's ${dir} (a ${peso(cfg.paperStakePhp)} test run leaves about ${peso(left)} after ${cfg.roundTripFeePct}% fees).`;
}

function track(state, key, price, status) {
  const now = new Date().toISOString();
  const prev = state[key] ?? { baselinePrice: null, baselineAt: null, lastPrice: null, lastAt: null, lastStatus: null };
  const next = { ...prev };
  if (positive(price)) {
    if (!positive(next.baselinePrice)) Object.assign(next, { baselinePrice: price, baselineAt: now, pingedPrice: price });
    next.lastPrice = price;
  }
  next.lastStatus = status;
  if (next.lastPrice !== prev.lastPrice || next.lastStatus !== prev.lastStatus || !prev.lastAt) next.lastAt = now;
  state[key] = next;
  return { prev, next };
}

function describe(item, cfg) {
  const { prev, next, price } = item;
  if (!positive(price)) {
    if (!positive(next.lastPrice)) return { first: 'No price yet, so there is nothing to compare.', last: '' };
    return { first: moveText(next.lastPrice, next.baselinePrice, 'At the last price I saw, since you first watched this', cfg), last: 'No fresh price this time.' };
  }
  if (!positive(prev.lastPrice)) return { first: 'This is the first look, so there is no move to compare yet.', last: '' };
  return {
    first: moveText(price, next.baselinePrice, 'Since you first watched this', cfg),
    last: moveText(price, prev.lastPrice, 'Since the last change I saw', cfg),
  };
}

// ---------- news ----------
const NEWS_RE = /\b(AI investment|semiconductors?|Nvidia|tariffs?|FOMC|CPI|SEC|outages?)\b/i;
const decode = (s) => s.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/<[^>]+>/g, '').trim();

async function news() {
  const query = encodeURIComponent('("AI investment" OR semiconductor OR Nvidia OR tariff OR FOMC OR CPI OR SEC OR outage) when:1d');
  const feeds = [
    web(['www', 'federalreserve', 'gov'], 'feeds', 'press_all.xml'),
    web(['www', 'coindesk', 'com'], 'arc', 'outboundfeeds', 'rss', ''),
    web(['news', 'google', 'com'], 'rss', 'search?q=' + query + '&hl=en-US&gl=US&ceid=US:en'),
  ];
  const results = await Promise.allSettled(feeds.map((u) => get(u, 'text')));
  const lists = results.map((r) => {
    if (r.status !== 'fulfilled') return [];
    return [...r.value.matchAll(/<item\b[\s\S]*?<\/item>/g)]
      .map(([xml]) => ({
        title: decode(xml.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? ''),
        at: Date.parse(decode(xml.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1] ?? '')),
      }))
      .filter((h) => Date.now() - h.at < 86_400_000 && NEWS_RE.test(h.title) && !/\b(buy|sell)(s|ing)?\b/i.test(h.title))
      .slice(0, 2);
  });
  return { titles: lists.flat().map((h) => h.title), failed: results.filter((r) => r.status !== 'fulfilled').length };
}

// ---------- alerts ----------
async function ping(item, priority) {
  const topic = process.env.NTFY_TOPIC;
  if (!topic) { console.log('No NTFY_TOPIC set, so no pop-up was sent.'); return false; }
  const headers = { Title: ascii('Watcher - ' + item.label) || 'Watcher', Priority: priority };
  if (item.link?.startsWith('https:')) headers.Click = ascii(item.link);
  const body = [
    `${item.label} ${SAYS[item.status]}.`,
    item.text.first,
    'Fast headlines can swing prices both ways, so take your time.',
  ].join('\n');
  try {
    const res = await fetch(web(NTFY, encodeURIComponent(topic)), { method: 'POST', headers, body, signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return true;
  } catch (err) {
    console.log('The pop-up did not go through (' + err.message + '). It will be tried again if the rule still applies.');
    return false;
  }
}

// ---------- checks ----------
async function checkToken(token, cfg) {
  const mint = token.mint ?? token.address;
  const major = mint === SOL || token.bucket === 'major';
  const item = { kind: major ? 'major' : 'meme', key: mint, label: token.label ?? 'This token', price: null, status: 'SKIPPED', locks: [], notes: [] };
  try {
    if (!MINT_RE.test(mint ?? '')) throw new Error('the address in the watchlist is not valid');
    const pair = await getPair(mint);
    item.price = Number(pair.priceUsd);
    item.link = pair.url;
    if (token.quick) item.label = String(pair.baseToken.symbol ?? '').replace(/[^\w$ .-]/g, '').slice(0, 20) || item.label;
    let report = null;
    if (!major) {
      report = await get(web(RUG, 'v1', 'tokens', mint, 'report')).catch(() => null);
    }
    Object.assign(item, major ? judgeMajor(pair) : judgeMeme(pair, report, cfg));
  } catch (err) {
    item.notes = [err.message];
  }
  return item;
}

async function checkStock(stock) {
  const item = { kind: 'stock', key: 'stock:' + stock.symbol, label: stock.label ?? stock.symbol, price: null, status: 'SKIPPED', locks: [], notes: [] };
  try {
    Object.assign(item, await stockQuote(stock.symbol), { status: 'WATCHING' });
  } catch (err) {
    item.notes = [err.message];
  }
  return item;
}

function print(item) {
  console.log(`\n${item.label} ${SAYS[item.status]}.`);
  if (item.score !== null && item.score !== undefined) console.log(`Safety score: ${item.score} out of 100.`);
  const why = [...item.locks, ...item.notes];
  if (why.length) console.log('Why: ' + why.join('; ') + '.');
  if (item.text) console.log([item.text.first, item.text.last].filter(Boolean).join('\n'));
}

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw new Error(`Could not read ${path}: ${err.code ?? 'it is not valid JSON'}`);
  }
}

async function main() {
  const raw = await readJson('./watchlist.json', {});
  const cfg = { ...raw, paperStakePhp: raw.paperStakePhp ?? 1000, phpPerUsd: raw.phpPerUsd ?? 64.23, roundTripFeePct: raw.roundTripFeePct ?? 2.0 };

  const flag = process.argv.indexOf('--mint');
  if (flag !== -1) {
    const mint = process.argv[flag + 1] ?? '';
    // never echo bad input: it could be something private pasted by mistake
    if (!MINT_RE.test(mint)) throw new Error('That does not look like a token address. Paste only the public token (mint) address.');
    const item = await checkToken({ mint, quick: true }, cfg);
    print(item);
    if (positive(item.price)) console.log('This was a one-off check, so nothing was saved.');
    return;
  }

  const state = await readJson('./last-state.json', {});
  const items = [
    ...(await Promise.all((cfg.tokens ?? []).map((t) => checkToken(t, cfg)))),
    ...(await Promise.all((cfg.stocks ?? []).map(checkStock))),
  ];
  for (const item of items) {
    Object.assign(item, track(state, item.key, item.price, item.status));
    item.text = describe(item, cfg);
  }

  for (const [kind, title] of [['major', 'Bigger coins'], ['meme', 'Meme coins'], ['stock', 'Stocks']]) {
    const group = items.filter((i) => i.kind === kind);
    if (!group.length) continue;
    console.log(`\n=== ${title} ===`);
    group.forEach(print);
  }

  const { titles, failed } = await news();
  console.log('\n=== Headlines from the last day ===');
  console.log(titles.length ? titles.map((t) => '- ' + t).join('\n') : 'Nothing matching came up.');
  if (failed) console.log(`${failed} news feed(s) could not be reached.`);
  console.log('Fast headlines can swing prices both ways, so there is no need to rush.');

  const due = items.map((item) => {
    const fresh = item.status === 'SETUP VALID' && item.next.pingedStatus !== 'SETUP VALID';
    const moved = positive(item.price) && Math.abs(pct(item.price, item.next.pingedPrice)) >= 15;
    if (item.status !== 'SETUP VALID') item.next.pingedStatus = item.status;
    return { item, fresh, moved };
  }).filter((d) => d.fresh || d.moved);

  const test = process.env.FORCE_TEST_PING === 'true';
  if (test && !due.length) {
    const item = items.find((i) => positive(i.price)) ?? items[0];
    if (item) await ping(item, item.status === 'SETUP VALID' ? 'urgent' : 'high');
    else console.log('The watchlist is empty, so there is nothing to test.');
  }
  for (const { item } of due) {
    if (await ping(item, item.status === 'SETUP VALID' ? 'urgent' : 'high')) {
      item.next.pingedStatus = item.status;
      if (positive(item.price)) item.next.pingedPrice = item.price;
    }
  }

  await writeFile('./last-state.json', JSON.stringify(state, null, 2) + '\n');
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
