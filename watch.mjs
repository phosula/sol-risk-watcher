import { readFile } from 'node:fs/promises';

const WSOL = 'So11111111111111111111111111111111111111112';
const T2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const MACRO_KW = ['fomc', 'rate', 'cpi', 'sec', 'outage'];
const FEEDS = [
  ['https:', '', ['www', 'federalreserve', 'gov'].join('.'), 'feeds', 'press_all.xml'].join('/'),
  ['https:', '', ['www', 'coindesk', 'com'].join('.'), 'arc', 'outboundfeeds', 'rss', ''].join('/'),
];

const usd = (n) => '$' + Math.round(n).toLocaleString('en-US');
const php = (n) => '₱' + Math.round(n).toLocaleString('en-US');

async function getJson(url) {
  const r = await fetch(url, {
    headers: { 'User-Agent': 'sol-risk-watcher/1.0' },
    signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

async function getMacroTag() {
  const cutoff = Date.now() - 86400000;
  for (const url of FEEDS) {
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': 'sol-risk-watcher/1.0' },
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) continue;
      const xml = await r.text();
      for (const item of (xml.match(/<item[\s\S]*?<\/item>/gi) || []).slice(0, 15)) {
        const title = (item.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').toLowerCase();
        const pub = Date.parse(item.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i)?.[1] || '');
        if (!Number.isNaN(pub) && pub < cutoff) continue;
        const hit = MACRO_KW.find((k) => title.includes(k));
        if (hit) return 'MACRO EVENT TODAY (' + hit.toUpperCase() + ')';
      }
    } catch {}
  }
  return null;
}

async function checkToken(t, cfg, macroTag) {
  const chain = t.chain || 'solana';
  const bucket = t.bucket || (t.mint === WSOL ? 'major' : 'meme');
  const stake = Number(cfg.paperStakePhp ?? 1000);
  const fx = Number(cfg.phpPerUsd ?? 64.23);
  const feeMult = 1 - Number(cfg.roundTripFeePct ?? 2) / 100;

  let pair = null;
  try {
    const dexUrl = ['https:', '', ['api', 'dexscreener', 'com'].join('.'), 'latest', 'dex', 'pairs', chain, t.pairId].join('/');
    const d = await getJson(dexUrl);
    pair = d?.pair || d?.pairs?.[0] || null;
  } catch (e) {
    console.log(t.label, 'DEX error:', e.message);
  }

  const liq = Number(pair?.liquidity?.usd || 0);
  if (!pair || liq <= 0 || Number(pair?.priceUsd || 0) <= 0) {
    return {
      status: 'DATA STALE',
      notify: false,
      tags: 'warning',
      title: t.label + ' - DATA STALE',
      body: '[' + bucket.toUpperCase() + '] DATA STALE\nPool unavailable\n' + (macroTag || 'DEX feed missing'),
    };
  }

  const scen =
    '+50%: ' + php(stake * 1.5 * feeMult) +
    ' | -30%: ' + php(stake * 0.7 * feeMult) +
    ' | 2/3 dump: ' + php(stake * (1 / Math.pow(5 / 3, 2)) * feeMult);
  const liqTxt = usd(liq) + ' (~' + php(liq * fx) + ')';

  if (bucket === 'major') {
    return {
      status: 'MAJOR TRACKING',
      notify: false,
      tags: 'chart_with_upwards_trend',
      title: t.label + ' - MAJOR TRACKING',
      body: '[MAJOR] MAJOR TRACKING | Liq ' + liqTxt + '\n' + scen + '\n' + (macroTag || 'No major flags'),
    };
  }

  let rep = null;
  try {
    if (chain === 'solana') {
      const rugUrl = ['https:', '', ['api', 'rugcheck', 'xyz'].join('.'), 'v1', 'tokens', t.mint, 'report'].join('/');
      rep = await getJson(rugUrl);
    }
  } catch (e) {
    console.log(t.label, 'RugCheck error:', e.message);
  }

  const markets = Array.isArray(rep?.markets) ? rep.markets : [];
  const mkt = markets.find((m) => m?.pubkey === t.pairId) || markets[0];
  const lp = mkt?.lp;
  const lpKnown =
    typeof lp?.lpLockedPct === 'number' ||
    typeof lp?.lpLockedUSD === 'number' ||
    typeof lp?.lpLocked === 'boolean';
  const lpLocked =
    typeof lp?.lpLockedPct === 'number'
      ? lp.lpLockedPct >= 80
      : Boolean(lp?.lpLocked || lp?.lpLockedUSD > 0);
  const rawHolders = Array.isArray(rep?.topHolders) ? rep.topHolders : null;

  if (!rep || !lpKnown || !rawHolders) {
    return {
      status: 'DATA STALE',
      notify: false,
      tags: 'warning',
      title: t.label + ' - DATA STALE',
      body: '[MEME] DATA STALE | Liq ' + liqTxt + '\n' + scen + '\n' + (macroTag || 'LP or holder data missing'),
    };
  }

  const skip = new Set([t.pairId, mkt?.pubkey, lp?.lpMint, lp?.baseVault, lp?.quoteVault].filter(Boolean));
  const holders = rawHolders.filter((h) => !skip.has(h?.address) && !skip.has(h?.owner) && !h?.insiderPool);
  const top5Usd =
    (Number(pair?.fdv || pair?.marketCap || 0) *
      holders.slice(0, 5).reduce((s, h) => s + Number(h?.pct || 0), 0)) /
    100;
  const top10Pct = holders.slice(0, 10).reduce((s, h) => s + Number(h?.pct || 0), 0);

  const flags = [];
  if (liq < 1000) flags.push('Pool under $1,000');
  if (!lpLocked) flags.push('LP unlocked');
  if (top5Usd > liq / 2) flags.push('Top 5 exceed quote side');
  if (flags.length) {
    return {
      status: 'AVOID',
      notify: false,
      tags: 'rotating_light',
      title: t.label + ' - AVOID',
      body: '[MEME] AVOID (0/100) | Liq ' + liqTxt + '\n' + scen + '\n' + (macroTag || flags[0]),
    };
  }

  let score = 100;
  if (rep.mintAuthority) {
    score -= 30;
    flags.push('Mint active');
  }
  const risks = JSON.stringify(rep.risks || []).toLowerCase();
  const exts = JSON.stringify(rep.tokenExtensions || rep.extensions || {}).toLowerCase();
  if (
    risks.includes('permanent delegate') ||
    ((rep.tokenProgram || rep.mintProgram) === T2022 && exts.includes('permanent'))
  ) {
    score -= 30;
    flags.push('Token-2022 permanent delegate');
  }
  if (rep.freezeAuthority) {
    score -= 25;
    flags.push('Freeze active');
  }
  if (top10Pct > 35) {
    score -= 15;
    flags.push('Top 10 hold ' + top10Pct.toFixed(1) + '%');
  }
  if (Number(rep.creatorBalancePct || 0) > 10) {
    score -= 10;
    flags.push('Creator > 10%');
  }

  score = Math.max(0, score);
  const status = score >= 80 ? 'SETUP VALID' : score >= 50 ? 'CAUTION' : 'AVOID';
  return {
    status,
    notify: status === 'SETUP VALID',
    tags: status === 'SETUP VALID' ? 'chart_with_upwards_trend' : 'warning',
    title: t.label + ' - ' + status + ' (' + score + '/100)',
    body:
      '[MEME] ' +
      status +
      ' (' +
      score +
      '/100) | Liq ' +
      liqTxt +
      '\n' +
      scen +
      '\n' +
      (macroTag || flags[0] || 'No major flags'),
  };
}

async function main() {
  const cfg = JSON.parse(await readFile(new URL('./watchlist.json', import.meta.url), 'utf8'));
  const force = String(process.env.FORCE_TEST_PING || '').toLowerCase() === 'true';
  const topic = (process.env.NTFY_TOPIC || '').trim();
  const macroTag = await getMacroTag();

  for (const t of Array.isArray(cfg?.tokens) ? cfg.tokens : []) {
    const res = await checkToken(t, cfg, macroTag);
    console.log(res.title + '\n' + res.body);
    if ((res.notify || force) && topic) {
      const ntfyUrl = ['https:', '', ['ntfy', 'sh'].join('.'), encodeURIComponent(topic)].join('/');
      const r = await fetch(ntfyUrl, {
        method: 'POST',
        headers: {
          Title: res.title.replace(/[^\x20-\x7E]/g, '-'),
          Priority: res.status === 'SETUP VALID' ? 'urgent' : 'high',
          Tags: res.tags,
        },
        body: res.body,
      });
      if (!r.ok) throw new Error('ntfy HTTP ' + r.status);
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
