import { readFile } from 'node:fs/promises';

const WSOL_MINT = 'So11111111111111111111111111111111111111112';
const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const MACRO_KEYWORDS = ['fomc', 'rate', 'cpi', 'sec', 'outage'];
const RSS_FEEDS = [
  'https://federalreserve.gov',
  'https://coindesk.com',
];

const fmtUsd = (n) => `$${Math.round(n).toLocaleString('en-US')}`;
const fmtPhp = (n) => `₱${Math.round(n).toLocaleString('en-US')}`;

async function fetchJson(url, timeoutMs = 10000) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'sol-risk-watcher/1.0 (read-only)' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} on ${url}`);
  return res.json();
}

async function fetchMacroTag() {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const url of RSS_FEEDS) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'sol-risk-watcher/1.0 (read-only)' },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) continue;
      const xml = await res.text();
      const items = xml.match(/<item[\s\S]*?<\/item>/gi) || [];
      for (const item of items.slice(0, 15)) {
        const title = (item.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '')
          .replace(/<!\[CDATA\[|\]\]>/g, '')
          .trim();
        const pubRaw = item.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i)?.[1]?.trim();
        const pubMs = pubRaw ? Date.parse(pubRaw) : NaN;
        if (!Number.isNaN(pubMs) && pubMs < cutoff) continue;
        const lower = title.toLowerCase();
        const hit = MACRO_KEYWORDS.find((kw) => lower.includes(kw));
        if (hit) return `MACRO EVENT TODAY (${hit.toUpperCase()})`;
      }
    } catch {
      // Ignore individual RSS timeouts so token checks still finish.
    }
  }
  return null;
}

function calcScenarios(stakePhp, roundTripFeePct, quoteUsd) {
  const feeMult = 1 - roundTripFeePct / 100;
  const upNet = stakePhp * 1.5 * feeMult;
  const stopNet = stakePhp * 0.7 * feeMult;
  const dumpPriceMult = quoteUsd > 0 ? 1 / Math.pow(1 + 2 / 3, 2) : 0;
  const dumpNet = stakePhp * dumpPriceMult * feeMult;

  return {
    upNet,
    stopNet,
    dumpNet,
    line: `+50%: ${fmtPhp(upNet)} | -30%: ${fmtPhp(stopNet)} | 2/3 dump: ${fmtPhp(dumpNet)}`,
  };
}

function pickMarket(report, pairId) {
  const markets = Array.isArray(report?.markets) ? report.markets : [];
  if (!markets.length) return null;
  const exact = markets.find((m) => m?.pubkey === pairId);
  if (exact) return exact;
  return [...markets].sort((a, b) => {
    const liqA = Number(a?.lp?.quoteUSD || 0) + Number(a?.lp?.baseUSD || 0);
    const liqB = Number(b?.lp?.quoteUSD || 0) + Number(b?.lp?.baseUSD || 0);
    return liqB - liqA;
  })[0];
}

function extractLpLock(market) {
  const lp = market?.lp;
  if (!lp || typeof lp !== 'object') return { known: false, locked: false, pct: null };
  if (typeof lp.lpLockedPct === 'number') {
    return { known: true, locked: lp.lpLockedPct >= 80, pct: lp.lpLockedPct };
  }
  if (typeof lp.lpLockedUSD === 'number') {
    return { known: true, locked: lp.lpLockedUSD > 0, pct: null };
  }
  if (typeof lp.lpLocked === 'number') {
    return { known: true, locked: lp.lpLocked > 0, pct: null };
  }
  if (typeof lp.lpLocked === 'boolean') {
    return { known: true, locked: lp.lpLocked, pct: lp.lpLocked ? 100 : 0 };
  }
  return { known: false, locked: false, pct: null };
}

function hasPermanentDelegate(report) {
  const owner = report?.tokenProgram || report?.mintProgram || report?.token?.owner || '';
  const risks = Array.isArray(report?.risks) ? report.risks : [];
  const riskMatch = risks.some((r) =>
    `${r?.name || ''} ${r?.description || ''}`.toLowerCase().includes('permanent delegate')
  );
  if (riskMatch) return true;
  if (owner !== TOKEN_2022_PROGRAM) return false;
  const extText = JSON.stringify(report?.tokenExtensions || report?.extensions || {}).toLowerCase();
  return extText.includes('permanentdelegate') || extText.includes('permanent_delegate');
}

async function evaluateToken(token, cfg, macroTag) {
  const chain = token.chain || 'solana';
  const bucket = token.bucket || (token.mint === WSOL_MINT ? 'major' : 'meme');
  const stake = Number(cfg.paperStakePhp ?? 1000);
  const fx = Number(cfg.phpPerUsd ?? 64.23);
  const feePct = Number(cfg.roundTripFeePct ?? 2.0);

  let pair = null;
  try {
    const dex = await fetchJson(`https://dexscreener.com{chain}/${token.pairId}`);
    pair = dex?.pair || dex?.pairs?.[0] || null;
  } catch (err) {
    console.log(`[${token.label}] DEX fetch error: ${err.message}`);
  }

  const liqUsd = Number(pair?.liquidity?.usd || 0);
  const quoteUsd = liqUsd / 2;
  const priceUsd = Number(pair?.priceUsd || 0);

  if (!pair || liqUsd <= 0 || priceUsd <= 0) {
    return {
      bucket,
      label: token.label,
      status: 'DATA STALE',
      score: null,
      shouldNotify: false,
      title: `${token.label} — DATA STALE`,
      tags: 'warning',
      body: [
        `[${bucket.toUpperCase()}] DATA STALE | Pool unavailable`,
        `Scenarios paused on ${fmtPhp(stake)} (${feePct}% fee)`,
        macroTag || 'Missing live DEX Screener pair data',
      ].join('\n'),
    };
  }

  const scenarios = calcScenarios(stake, feePct, quoteUsd);
  const liqText = `${fmtUsd(liqUsd)} (~${fmtPhp(liqUsd * fx)})`;

  if (bucket === 'major') {
    return {
      bucket,
      label: token.label,
      status: 'MAJOR TRACKING',
      score: null,
      shouldNotify: false,
      title: `${token.label} — MAJOR TRACKING`,
      tags: 'chart_with_upwards_trend',
      body: [
        `[MAJOR] MAJOR TRACKING | Liq ${liqText}`,
        scenarios.line,
        macroTag || 'No major flags',
      ].join('\n'),
    };
  }

  if (chain !== 'solana') {
    return {
      bucket,
      label: token.label,
      status: 'DATA STALE',
      score: null,
      shouldNotify: false,
      title: `${token.label} — UNVERIFIED CHAIN`,
      tags: 'warning',
      body: [
        `[MEME] DATA STALE | Liq ${liqText}`,
        scenarios.line,
        macroTag || `No automated contract audit for ${chain}`,
      ].join('\n'),
    };
  }

  let report = null;
  try {
    report = await fetchJson(`https://rugcheck.xyz{token.mint}/report`);
    console.log(`[${token.label}] RugCheck keys:`, Object.keys(report || {}));
  } catch (err) {
    console.log(`[${token.label}] RugCheck fetch error: ${err.message}`);
  }

  const market = pickMarket(report, token.pairId);
  const lpLock = extractLpLock(market);
  const rawHolders = Array.isArray(report?.topHolders) ? report.topHolders : null;

  if (!report || !lpLock.known || !rawHolders) {
    return {
      bucket,
      label: token.label,
      status: 'DATA STALE',
      score: null,
      shouldNotify: false,
      title: `${token.label} — DATA STALE`,
      tags: 'warning',
      body: [
        `[MEME] DATA STALE | Liq ${liqText}`,
        scenarios.line,
        macroTag || 'LP lock or holder data missing from RugCheck',
      ].join('\n'),
    };
  }

  const skipAddresses = new Set(
    [token.pairId, market?.pubkey, market?.lp?.lpMint, market?.lp?.baseVault, market?.lp?.quoteVault].filter(Boolean)
  );
  const holders = rawHolders.filter(
    (h) => !skipAddresses.has(h?.address) && !skipAddresses.has(h?.owner) && !h?.insiderPool
  );

  const fdvUsd = Number(pair?.fdv || pair?.marketCap || 0);
  const top5Pct = holders.slice(0, 5).reduce((sum, h) => sum + Number(h?.pct || 0), 0);
  const top10Pct = holders.slice(0, 10).reduce((sum, h) => sum + Number(h?.pct || 0), 0);
  const top5Usd = fdvUsd > 0 ? (fdvUsd * top5Pct) / 100 : 0;

  const flags = [];
  if (liqUsd < 1000) flags.push('Pool under $1,000 floor');
  if (!lpLock.locked) flags.push('LP unlocked');
  if (top5Usd > quoteUsd && quoteUsd > 0) flags.push('Top 5 exceed quote side');

  if (flags.length > 0) {
    return {
      bucket,
      label: token.label,
      status: 'AVOID',
      score: 0,
      shouldNotify: false,
      title: `${token.label} — AVOID`,
      tags: 'rotating_light',
      body: [
        `[MEME] AVOID (0/100) | Liq ${liqText}`,
        scenarios.line,
        macroTag ? `${flags[0]} | ${macroTag}` : flags[0],
      ].join('\n'),
    };
  }

  let score = 100;
  if (report?.mintAuthority) {
    score -= 30;
    flags.push('Active mint authority');
  }
  if (hasPermanentDelegate(report)) {
    score -= 30;
    flags.push('Token-2022 permanent delegate');
  }
  if (report?.freezeAuthority) {
    score -= 25;
    flags.push('Active freeze authority');
  }
  if (top10Pct > 35) {
    score -= 15;
    flags.push(`Top 10 hold ${top10Pct.toFixed(1)}%`);
  }
  const creatorPct = Number(report?.creatorBalancePct || 0);
  if (creatorPct > 10) {
    score -= 10;
    flags.push(`Creator holds ${creatorPct.toFixed(1)}%`);
  }

  score = Math.max(0, score);
  const status = score >= 80 ? 'SETUP VALID' : score >= 50 ? 'CAUTION' : 'AVOID';

  return {
    bucket,
    label: token.label,
    status,
    score,
    shouldNotify: status === 'SETUP VALID',
    title: `${token.label} — ${status} (${score}/100)`,
    tags: status === 'SETUP VALID' ? 'chart_with_upwards_trend' : 'warning',
    body: [
      `[MEME] ${status} (${score}/100) | Liq ${liqText}`,
      scenarios.line,
      macroTag || flags[0] || 'No major flags',
    ].join('\n'),
  };
}

async function sendNtfy(result, isUrgent) {
  const topic = (process.env.NTFY_TOPIC || '').trim();
  if (!topic) {
    console.log('NTFY_TOPIC not set; skipping push alert.');
    return;
  }
  const res = await fetch(`https://ntfy.sh{encodeURIComponent(topic)}`, {
    method: 'POST',
    headers: {
      Title: result.title,
      Priority: isUrgent ? 'urgent' : 'high',
      Tags: result.tags,
      'Content-Type': 'text/plain; charset=utf-8',
    },
    body: result.body,
  });
  });
  if (!res.ok) {
    throw new Error('ntfy POST failed: HTTP ' + res.status);
  }
}

async function main() {
  const cfg = JSON.parse(await readFile(new URL('./watchlist.json', import.meta.url), 'utf8'));
  const tokens = Array.isArray(cfg && cfg.tokens) ? cfg.tokens : [];
  const forcePing = String(process.env.FORCE_TEST_PING || '').toLowerCase() === 'true';
  const macroTag = await fetchMacroTag();

  for (const token of tokens) {
    const result = await evaluateToken(token, cfg, macroTag);
    console.log('\n--- ' + result.title + ' ---\n' + result.body + '\n');
    if (result.shouldNotify || forcePing) {
      await sendNtfy(result, result.status === 'SETUP VALID');
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
