// Token Radar — model radar-2.
//
// What this file does, in one paragraph: it reads the frozen DefiLlama
// snapshot (14 Nov 2026), picks the pre-token protocols worth ranking,
// scores each one with a single transparent formula that uses only the
// snapshot's own numbers, and writes the ranked board plus the farm plan
// for every row. Nothing here looks at the live internet, no protocol
// name is ever special-cased, and the same code scores every row.
//
// The formula (all inputs from the snapshot, nothing invented):
//
//   base      = tvl_usd * 0.25
//   growth    = clamp(change_7d, -60, +300)          // percent; null -> 0
//   growthMul = 1 + (growth / 100) * 0.5
//   age       = days from listed_at to the snapshot date; null -> 365
//   matureMul = 0.6 + min(age, 1095) / 1095 * 0.4
//   implied   = max(1, round(base * growthMul * matureMul))
//
// Why the growth cap is 300 and not the starter's 120: I tested both on
// the frozen snapshot. The top 20 rows are identical under either cap,
// and the only material move is a protocol whose TVL rose 4,448% in a
// week (listed 30 Sep 2026, TVL $47.6M) moving from rank 35 to rank 26:
// a cap of 120 flattens a 4,448% week to the same growth as a 120% week,
// while 300 still bounds the effect (multiplier 2.5 instead of 1.6) so
// one week can never outrank TVL. A log-scaled variant was also tested
// and rejected: it changed 18 of the top 20 and moved rows by up to 36
// places, because it shrank ordinary growth as well as the outlier.
// The cap, the weight and the maturity range are printed on the
// dashboard, so a reader can reproduce every number.

export interface SnapProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface SnapDoc {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapProtocol[];
  watchlist: string[];
}

export interface ModelParams {
  baseMultiple: number;
  growthWeight: number;
  growthLow: number;
  growthHigh: number;
  maturityBase: number;
  maturitySpan: number;
  maturityDays: number;
  unknownAgeDays: number;
}

export const MODEL_VERSION = 'radar-2';

export const PARAMS: ModelParams = {
  baseMultiple: 0.25,
  growthWeight: 0.5,
  growthLow: -60,
  growthHigh: 300,
  maturityBase: 0.6,
  maturitySpan: 0.4,
  maturityDays: 1095,
  unknownAgeDays: 365,
};

// How many below-floor pre-token protocols the early radar carries.
export const EARLY_COUNT = 160;
// How many already-trading protocols the Live view lists, by market cap.
export const LIVE_COUNT = 24;

export interface ModelBreakdown {
  baseMultiple: number;
  growthPct: number;
  growthMultiplier: number;
  maturityMultiplier: number;
  ageDays: number | null;
}

export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  age_days: number | null;
  implied_value_usd: number;
  model: ModelBreakdown;
  farm_steps: string[];
  flags: string[];
}

export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  age_days: number | null;
  implied_value_usd: number;
  growth_multiplier: number;
  maturity_multiplier: number;
  flags: string[];
  watch: boolean;
}

export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model: ModelParams;
  model_version: string;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  rows: RadarRow[];
  live: LiveRow[];
}

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;
const VERSION_TAIL = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/** Days from `listed` to the snapshot date, at least 0; null when unknown. */
export function daysListed(asOf: string, listed: string | null): number | null {
  if (listed === null) return null;
  const end = Date.parse(`${asOf}T00:00:00Z`);
  const start = Date.parse(`${listed}T00:00:00Z`);
  if (!Number.isFinite(end) || !Number.isFinite(start)) return null;
  return Math.max(0, Math.floor((end - start) / DAY_MS));
}

/** A protocol records no token at all: no market cap, no CoinGecko id, no ticker. */
export function hasNoToken(p: SnapProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/**
 * Rankable means pre-token, not an exchange, and not a versioned pool
 * (a name ending in V2 / 2.0 is a pool of another protocol, not a launch
 * of its own). The watchlist rule already excludes wrapped, staked and
 * bridged products; this rule is the same idea, applied to the early rows.
 */
export function isRankable(p: SnapProtocol): boolean {
  return hasNoToken(p) && p.category !== 'CEX' && !VERSION_TAIL.test(p.name);
}

export interface Scored {
  implied: number;
  growthPct: number;
  growthMultiplier: number;
  maturityMultiplier: number;
  ageDays: number | null;
}

/** Score one protocol. Pure function of the snapshot row and the params. */
export function score(p: SnapProtocol, asOf: string, params: ModelParams = PARAMS): Scored {
  const ageDays = daysListed(asOf, p.listed_at);
  const rawGrowth = asNumber(p.change_7d, 0);
  const growthPct = clamp(rawGrowth, params.growthLow, params.growthHigh);
  const growthMultiplier = 1 + (growthPct / 100) * params.growthWeight;
  const ageForModel = ageDays ?? params.unknownAgeDays;
  const maturityMultiplier =
    params.maturityBase +
    (Math.min(Math.max(ageForModel, 0), params.maturityDays) / params.maturityDays) * params.maturitySpan;
  const implied = Math.max(1, Math.round(p.tvl_usd * params.baseMultiple * growthMultiplier * maturityMultiplier));
  return { implied, growthPct, growthMultiplier, maturityMultiplier, ageDays };
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/** First chain named, or a neutral fallback for the farm plan. */
function firstChain(p: SnapProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}

/** Farm capital, from the protocol's own TVL — bigger protocols get a bigger position. */
function capitalFor(p: SnapProtocol): number {
  if (p.tvl_usd >= 5_000_000_000) return 250;
  if (p.tvl_usd >= 1_000_000_000) return 150;
  if (p.tvl_usd >= 100_000_000) return 100;
  return 50;
}

/** Hold length: younger protocols need a longer qualifying window. */
function holdFor(ageDays: number | null): number {
  if (ageDays === null) return 30;
  if (ageDays < 180) return 60;
  if (ageDays < 365) return 45;
  return 30;
}

/** The one action for this category, in plain words a farmer can follow. */
function actionFor(p: SnapProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) {
    return `Lend $${capital} of USDC on ${name} on ${chain} and leave the loan open.`;
  }
  if (c.includes('dex') || c.includes('yield') || c.includes('leveraged farm')) {
    return `Add $${capital} of liquidity to the main pool of ${name} on ${chain} and leave it in place.`;
  }
  if (c.includes('bridge')) {
    return `Bridge $${capital} of USDC to ${chain} with ${name}, then use the bridged funds inside its app.`;
  }
  if (c.includes('staking') || c.includes('restak')) {
    return `Stake $${capital} through ${name} and keep the staking receipt safe.`;
  }
  if (c.includes('perpetual') || c.includes('derivative')) {
    return `Put $${capital} of USDC up as margin on ${name} and open one small hedged position.`;
  }
  if (c.includes('prediction')) {
    return `Fund $${capital} on ${name} and take one position in a market.`;
  }
  if (c.includes('curator') || c.includes('allocator')) {
    return `Put $${capital} into a ${name} vault on ${chain} and hold the vault shares.`;
  }
  if (c.includes('stable')) {
    return `Mint or deposit $${capital} of the stable asset through ${name} on ${chain}.`;
  }
  if (c.includes('rwa')) {
    return `Mint $${capital} of the yield-bearing asset from ${name} on ${chain} and hold it.`;
  }
  if (c.includes('insurance')) {
    return `Buy $${capital} of cover from ${name} on ${chain} and keep the policy active.`;
  }
  return `Deposit $${capital} of USDC into ${name} on ${chain} and leave the position open.`;
}

interface Step {
  text: string;
  cost: string;
  time: string;
}

/** One step as a single string: action, cost, time. Kept inside 20–600 chars. */
function stepLine(step: Step): string {
  let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Check the protocol's own page before you move anything.`;
  return s;
}

/**
 * Six farm steps, derived only from this protocol's category, chains,
 * TVL and age. No step mentions a protocol by a special rule.
 */
export function farmPlan(p: SnapProtocol, ageDays: number | null): string[] {
  const chain = firstChain(p);
  const capital = capitalFor(p);
  const hold = holdFor(ageDays);
  const gas = capital >= 150 ? 8 : 4;
  const steps: Step[] = [
    {
      text: 'Set up a fresh wallet that holds only the money you plan to farm, and write its seed phrase on paper, never in a screenshot.',
      cost: 'under $3 of gas for the first transaction',
      time: '5 minutes',
    },
    {
      text: actionFor(p, capital, chain),
      cost: `$${capital} of capital and about $${gas} of gas`,
      time: '15 minutes to set up',
    },
    {
      text: 'Do one qualifying action every week, such as a deposit, a borrow, a swap or a vote.',
      cost: 'about $2 of gas a week',
      time: '10 minutes a week',
    },
    {
      text: `Keep the position open for at least ${hold} days, so it is counted in more than one snapshot.`,
      cost: `the $${capital} stays in the position`,
      time: `${hold} days`,
    },
    {
      text: 'Before you withdraw, open the protocol’s own points or rewards page and claim only through the link it publishes itself.',
      cost: 'no fee to check, and never pay to claim',
      time: '10 minutes',
    },
    {
      text: 'Log the wallet, the dates and every transaction, so you can repeat the position or unwind it cleanly.',
      cost: 'nothing but the log',
      time: '5 minutes',
    },
  ];
  return steps.map(stepLine);
}

/** Warnings the dashboard shows next to a row: missing growth or age data. */
function flagsFor(p: SnapProtocol): string[] {
  const flags: string[] = [];
  if (p.change_7d === null) flags.push('growth-not-reported');
  if (p.listed_at === null) flags.push('age-unknown');
  return flags;
}

/** The board: every watchlist slug, plus the 160 biggest early protocols below the floor. */
export function buildBoard(doc: SnapDoc, params: ModelParams = PARAMS): BoardRow[] {
  const bySlug = new Map(doc.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, SnapProtocol>();
  for (const slug of doc.watchlist) {
    const p = bySlug.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  const early = doc.protocols
    .filter((p) => !chosen.has(p.slug) && isRankable(p) && p.tvl_usd < doc.floor_usd)
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
    .slice(0, EARLY_COUNT);
  for (const p of early) chosen.set(p.slug, p);

  const scored = [...chosen.values()].map((p) => ({ p, s: score(p, doc.as_of, params) }));
  scored.sort((a, b) => b.s.implied - a.s.implied || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  return scored.map((item, i) => {
    const { p, s } = item;
    return {
      rank: i + 1,
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      change_7d: p.change_7d,
      mcap_usd: p.mcap_usd,
      listed_at: p.listed_at,
      gecko_id: p.gecko_id,
      symbol: p.symbol,
      token_status: 'pre-token' as const,
      age_days: s.ageDays,
      implied_value_usd: s.implied,
      model: {
        baseMultiple: params.baseMultiple,
        growthPct: s.growthPct,
        growthMultiplier: round4(s.growthMultiplier),
        maturityMultiplier: round4(s.maturityMultiplier),
        ageDays: s.ageDays,
      },
      farm_steps: farmPlan(p, s.ageDays),
      flags: flagsFor(p),
    };
  });
}

/** Protocols that already trade, by market cap — shown apart, never ranked. */
export function liveList(doc: SnapDoc): LiveRow[] {
  return doc.protocols
    .filter((p) => !hasNoToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, LIVE_COUNT)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
    }));
}

function toRadarRow(row: BoardRow, watchlist: string[]): RadarRow {
  return {
    rank: row.rank,
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: row.chains,
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    mcap_usd: row.mcap_usd,
    listed_at: row.listed_at,
    age_days: row.age_days,
    implied_value_usd: row.implied_value_usd,
    growth_multiplier: row.model.growthMultiplier,
    maturity_multiplier: row.model.maturityMultiplier,
    flags: row.flags,
    watch: watchlist.includes(row.slug),
  };
}

/** Board + dashboard data, from one snapshot. */
export function buildRadar(doc: SnapDoc, params: ModelParams = PARAMS): { board: BoardRow[]; radar: RadarData } {
  const board = buildBoard(doc, params);
  const live = liveList(doc);
  const early = board.filter((r) => !doc.watchlist.includes(r.slug)).length;
  const radar: RadarData = {
    as_of: doc.as_of,
    source: doc.source,
    floor_usd: doc.floor_usd,
    model: params,
    model_version: MODEL_VERSION,
    watchlist_size: doc.watchlist.length,
    board_size: board.length,
    early_size: early,
    live_size: live.length,
    rows: board.map((r) => toRadarRow(r, doc.watchlist)),
    live,
  };
  return { board, radar };
}

/** Parse and validate the snapshot file's text. */
export function parseSnapshot(text: string): SnapDoc {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new SnapshotError('snapshot.json is not a JSON object');
  }
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) {
    throw new SnapshotError('snapshot.json has no as_of date');
  }
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) {
    throw new SnapshotError('snapshot.json has no floor_usd');
  }
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) {
    throw new SnapshotError('snapshot.json has no watchlist of slugs');
  }
  const protocols: SnapProtocol[] = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) {
      throw new SnapshotError(`snapshot.json protocol ${i} is not an object`);
    }
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

/** The gate's board checks, run locally before anything is handed in. */
export function boardProblem(board: BoardRow[], doc: SnapDoc): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = doc.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `board misses ${missing.length} watchlist slug(s): ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) {
    if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  }
  for (let i = 1; i < board.length; i++) {
    if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) {
      return `row ${i + 1} outranks row ${i} on implied value`;
    }
  }
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return 'all rows share one implied value: that is not a ranking';
  }
  for (const r of board) {
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) {
      if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    }
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) {
      return `${r.slug} has implied value ${r.implied_value_usd}`;
    }
  }
  return null;
}

/** The dashboard's dataset as one script tag's worth of JavaScript. */
export function radarScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
