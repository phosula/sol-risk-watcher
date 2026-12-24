// Read-only Solana token risk watcher. Node 22, no dependencies.
// Reports rule-check statuses and downside math only.
import { readFile } from 'node:fs/promises';

const MIN_LIQUIDITY_USD = 1000;
const MIN_LP_LOCKED_PCT = 90; // below this, LP counts as unlocked
const WSOL = 'So11111111111111111111111111111111111111112';
const NO_AUTHORITY = '11111111111111111111111111111111';
const FEEDS = [
  ['Federal Reserve', 'https://www.federalreserve.gov/feeds/press_all.xml'],
  ['CoinDesk', 'https://www.coindesk.com/arc/outboundfeeds/rss/'],
];
// SEC is case-sensitive so that "sec" (seconds) does not match.
const KEYWORDS = [/\bFOMC\b/i, /\brates?\b/i, /\bCPI\b/i, /\bSEC\b/, /\boutages?\b/i];

async function request(url, as = 'json', attempts = 2) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'solana-risk-watcher/1.0' },
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res[as]();
    } catch (err) {
      if (i >= attempts) throw err;
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

const positive = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};
const usd = (n) => `$${Math.round(n).toLocaleString('en-US')}`;
const php = (n) => `₱${Math.round(n).toLocaleString('en-US')}`;

function scenarios(cfg) {
  const stake = cfg.paperStakePhp;
  const keep = 1 - cfg.roundTripFeePct / 100;
  // x*y=k: tokens worth 2/3 of the quote reserve (at spot) enter the pool.
  // Price after = (1 / (1 + 2/3))^2 = 0.36 of the price before.
  const dumpFactor = (1 / (1 + 2 / 3)) ** 2;
  return [
    ['+50% upside', 1.5],
    ['-30% stop-out', 0.7],
    ['2/3 quote-side dump', dumpFactor],
  ].map(([name, factor]) => {
    const net = stake * factor * keep;
    const diff = net - stake;
    const move = Math.round((factor - 1) * 100);
    return `  ${name} (price ${move > 0 ? '+' : ''}${move}%): ${php(net)} net (${diff >= 0 ? '+' : '-'}${php(Math.abs(diff))})`;
  });
}

// Returns { avoid, slippage, stale, info }
function evaluate(token, dex, report, cfg) {
  const out = { avoid: [], slippage: [], stale: [], info: [] };

  const pair = [dex?.pair, ...(dex?.pairs ?? [])].find((p) => p?.pairAddress === token.pairId);
  if (!pair) out.stale.push('DexScreener pair missing');
  if (!report || report.mint !== token.mint) out.stale.push('RugCheck report missing or for another mint');
  if (!pair || !report) return out;

  // Liquidity
  const liquidity = positive(pair.liquidity?.usd);
  if (liquidity === null) {
    out.stale.push('pool liquidity missing');
  } else {
    out.info.push(`Liquidity: ${usd(liquidity)} (~${php(liquidity * cfg.phpPerUsd)})`);
    if (liquidity < MIN_LIQUIDITY_USD) out.avoid.push(`liquidity below ${usd(MIN_LIQUIDITY_USD)}`);
  }

  // Authorities
  const baseline = token.mint === WSOL && /baseline/i.test(token.label);
  if (baseline) {
    out.info.push('Authority checks skipped (wrapped SOL baseline)');
  } else {
    for (const key of ['mintAuthority', 'freezeAuthority']) {
      const source = [report.token, report].filter((o) => o && key in o);
      if (source.length === 0) out.stale.push(`${key} missing`);
      else if (source.some((o) => o[key] && o[key] !== NO_AUTHORITY)) out.avoid.push(`active ${key}`);
    }
  }
  if (report.rugged === true) out.avoid.push('RugCheck marks token as rugged');

  // LP lock, for the watched pool only
  const markets = Array.isArray(report.markets) ? report.markets : [];
  const market = markets.find((m) => m?.pubkey === token.pairId);
  const locked = market?.lp?.lpLockedPct;
  if (typeof locked !== 'number') {
    out.stale.push('LP lock data missing for this pool');
  } else {
    out.info.push(`LP locked: ${locked.toFixed(1)}%`);
    if (locked < MIN_LP_LOCKED_PCT) out.avoid.push(`LP unlocked (under ${MIN_LP_LOCKED_PCT}% locked)`);
  }

  // Holder concentration against the other side of the pool
  const isBase = pair.baseToken?.address === token.mint;
  const isQuote = pair.quoteToken?.address === token.mint;
  const priceUsd = positive(pair.priceUsd);
  const priceNative = positive(pair.priceNative);
  if ((!isBase && !isQuote) || !priceUsd || !priceNative) {
    out.stale.push('token price or pair side missing');
    return out;
  }
  const tokenUsd = isBase ? priceUsd : priceUsd / priceNative;
  const otherAmount = positive(isBase ? pair.liquidity?.quote : pair.liquidity?.base);
  const otherPrice = isBase ? priceUsd / priceNative : priceUsd;
  if (otherAmount === null) {
    out.stale.push('quote-side liquidity missing');
    return out;
  }
  const quoteUsd = otherAmount * otherPrice;
  out.info.push(`Quote side: ${usd(quoteUsd)}`);

  const known = report.knownAccounts ?? {};
  const pools = new Set([token.pairId]);
  for (const m of markets) {
    for (const a of [m?.pubkey, m?.liquidityAAccount, m?.liquidityBAccount]) if (a) pools.add(a);
  }
  // Pools and token lockers are not wallets.
  for (const [address, meta] of Object.entries(known)) {
    if (['AMM', 'LOCKER'].includes(meta?.type)) pools.add(address);
  }

  const wallets = new Map();
  let badHolder = false;
  for (const h of report.topHolders ?? []) {
    if (pools.has(h.address) || pools.has(h.owner)) continue;
    const amount = Number(h.uiAmount ?? Number(h.amount) / 10 ** Number(h.decimals));
    const id = h.owner || h.address;
    if (!id || !Number.isFinite(amount)) { badHolder = true; continue; }
    wallets.set(id, (wallets.get(id) ?? 0) + amount);
  }
  if (badHolder || wallets.size === 0) {
    out.stale.push('holder data missing or unreadable');
    return out;
  }
  const top5 = [...wallets.values()].sort((a, b) => b - a).slice(0, 5);
  const top5Usd = top5.reduce((sum, n) => sum + n, 0) * tokenUsd;
  out.info.push(`Top ${top5.length} non-pool wallets: ${usd(top5Usd)}`);
  if (top5Usd > quoteUsd) out.slippage.push('top 5 wallets hold more value than the quote side');

  return out;
}

async function checkToken(token, cfg) {
  const [dex, report] = await Promise.allSettled([
    request(`https://api.dexscreener.com/latest/dex/pairs/${token.chain}/${token.pairId}`),
    request(`https://api.rugcheck.xyz/v1/tokens/${token.mint}/report`),
  ]);

  let result;
  const failed = [];
  if (dex.status === 'rejected') failed.push(`DexScreener fetch failed: ${dex.reason.message}`);
  if (report.status === 'rejected') failed.push(`RugCheck fetch failed: ${report.reason.message}`);
  try {
    result = failed.length
      ? { avoid: [], slippage: [], stale: failed, info: [] }
      : evaluate(token, dex.value, report.value, cfg);
  } catch (err) {
    result = { avoid: [], slippage: [], stale: [`unreadable data: ${err.message}`], info: [] };
  }

  const status = result.slippage.length ? 'HIGH SLIPPAGE / AVOID'
    : result.avoid.length ? 'AVOID'
    : result.stale.length ? 'DATA STALE'
    : 'SETUP VALID';
  const reasons = [...result.slippage, ...result.avoid, ...result.stale];
  return { label: token.label, status, reasons, info: result.info };
}

const decode = (s) => s
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  .trim();

const tag = (xml, name) => decode(xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`))?.[1] ?? '');

async function checkMacro() {
  const now = Date.now();
  const matches = [];
  const errors = [];
  await Promise.all(FEEDS.map(async ([source, url]) => {
    try {
      const xml = await request(url, 'text');
      const items = xml.match(/<item[\s>][\s\S]*?<\/item>/g);
      if (!items) throw new Error('no RSS items');
      for (const item of items) {
        const title = tag(item, 'title');
        const age = now - Date.parse(tag(item, 'pubDate'));
        if (age >= 0 && age <= 86_400_000 && KEYWORDS.some((re) => re.test(title))) {
          matches.push(`${source}: ${title}`);
        }
      }
    } catch (err) {
      errors.push(`${source} (${err.message})`);
    }
  }));
  return { matches, errors };
}

async function notify(message) {
  const topic = process.env.NTFY_TOPIC;
  if (!topic) throw new Error('NTFY_TOPIC is not set');
  // ntfy turns bodies over 4096 bytes into attachments, so split on lines.
  const chunks = [''];
  for (const line of message.split('\n')) {
    const next = chunks.at(-1) ? `${chunks.at(-1)}\n${line}` : line;
    if (Buffer.byteLength(next) > 3800 && chunks.at(-1)) chunks.push(line);
    else chunks[chunks.length - 1] = next;
  }
  for (const body of chunks) {
    const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain; charset=utf-8', Title: 'Solana risk watcher' },
      body,
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`ntfy POST failed: HTTP ${res.status}`);
  }
}

const cfg = JSON.parse(await readFile(new URL('./watchlist.json', import.meta.url), 'utf8'));
if (!positive(cfg.paperStakePhp) || !positive(cfg.phpPerUsd)
  || !Number.isFinite(cfg.roundTripFeePct) || !Array.isArray(cfg.tokens) || !cfg.tokens.length) {
  throw new Error('watchlist.json is missing required values');
}

const macro = await checkMacro();
const results = [];
for (const token of cfg.tokens) results.push(await checkToken(token, cfg)); // sequential: rate limits

const lines = [`Rule check ${new Date().toISOString()}`];
if (macro.matches.length) lines.push('', 'MACRO EVENT TODAY', ...macro.matches.slice(0, 8).map((m) => `  ${m}`));
if (macro.errors.length) lines.push('', `MACRO CHECK INCOMPLETE: ${macro.errors.join(', ')}`);
for (const r of results) {
  lines.push('', `${r.label}: ${r.status}`);
  lines.push(...r.reasons.map((x) => `  ! ${x}`), ...r.info.map((x) => `  ${x}`));
}
lines.push('', `Scenarios on ${php(cfg.paperStakePhp)}, after ${cfg.roundTripFeePct}% round-trip fee:`, ...scenarios(cfg));
const message = lines.join('\n');
console.log(message);

if (process.env.FORCE_TEST_PING === 'true' || results.some((r) => r.status === 'SETUP VALID')) {
  await notify(message);
  console.log('\nNotification sent.');
}
