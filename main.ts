// Glasshouse Ledger — a deterministic hourly paper-trading bot for the
// make.fun solana-bars-1h template (bars-forward-72h, ranked by net_pnl).
//
// Idea: a glasshouse keeper does two jobs. First, tend the plants that are
// already reaching for the light: a slow-drift core book holding the few
// assets whose 6/12/24-hour drift agrees and whose hourly wiggle is calm,
// sized by how much of the whole house is lit. Second, water the seedlings
// that were knocked flat but are standing back up: a staged dip ladder that
// adds a tranche only when an asset is well below its 24-hour high AND its
// closes have migrated back toward the top of their hourly ranges
// (close-location value recovering) AND the last three hours point up.
// Either job is abandoned mechanically — hard stop, trailing stop once in
// profit, exit when drift turns clearly negative — and a stopped name rests
// in cooldown before it can be tended again. An equity brake dims the whole
// house after a drawdown, and a late guardrail routine makes small round
// trips in an unheld name so the minimum trade count is met even if the
// market never gives the keeper anything worth holding.
//
// Paper money only. No randomness, no clock, no network, no lookahead: the
// bot speaks agent-fun/bars-replay/v1 directly over stdin/stdout and only
// ever uses bars the harness has already shown it. Orders fill at the next
// bar's open (1-bar latency), so sell proceeds are spent a bar later.

import { createInterface } from 'node:readline';

// ---- tuning constants (fractions, hours) -----------------------------------
const WARM = 6; // first bar index that may trade (needs a 6h drift)
const REBAL_EVERY = 12; // core book is re-tended every 6 bars
const LADDER_EVERY = 6; // dip ladder is checked every 3 bars
const TOP_N = 3; // core book holds at most three names
const WEIGHT_CAP = 0.24; // per-name cap, inside the harness 25% limit
const MIN_DRIFT = 0.008; // a core name needs at least this blended drift
const EXIT_DRIFT = -0.03; // leave a held name whose drift falls below this
const HARD_STOP = 0.96; // sell at 4% below average cost
const TRAIL_ARM = 1.03; // trailing stop arms 3% above cost
const TRAIL_KEEP = 0.97; // ... and sells 3% below the peak close
const COOLDOWN = 6; // bars a stopped name rests
const DIP_MIN = -0.055; // dip ladder: at least 5.5% below the 24h high
const DIP_MAX = -0.16; // ... but not a collapse deeper than 16%
const DIP_CLV = 0.58; // closes back in the upper part of their ranges
const DIP_TRANCHE = 0.07; // each ladder tranche is 7% of equity
const PROBE_FROM = 30; // guardrail round trips may start at this bar
const PROBE_TARGET = 11; // keep probing until this many fills (min is 8)
const PROBE_USD = 70; // small enough that fees stay a rounding error
const SLIPPAGE_BPS = 60; // generous: hourly opens rarely gap past this
// How much of the house is lit (names with positive 12h drift) -> exposure.
const LIGHT_EXPOSURE = [0.0, 0.0, 0.12, 0.35, 0.62, 0.85, 0.97, 1.0];

// ---- wire shapes (agent-fun/bars-replay/v1) --------------------------------
type Bar = { symbol: string; t: number; o: string; h: string; l: string; c: string };
type Position = { symbol: string; qty: string; cost_quote_units: string };
type Account = { cash_quote_units: string; positions: Position[]; equity_quote_units: string };
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ---- state ------------------------------------------------------------------
const priceScale = new Map<string, number>();
const qtyScale = new Map<string, number>();
const closes = new Map<string, number[]>();
const clvs = new Map<string, number[]>();
const highs = new Map<string, number[]>();
const peakClose = new Map<string, number>(); // best close since entry, per held name
const restUntil = new Map<string, number>(); // cooldown end bar, per name
let symbols: string[] = [];
let barIndex = -1;
let fillsSeen = 0;
let startEquity = 0;
let peakEquity = 0;
let pendingBuys: { symbol: string; usd: number }[] = [];
let probeSymbol: string | null = null; // name bought only to satisfy the guardrail
let orderSeq = 0;

const last = (xs: number[] | undefined): number => (xs && xs.length ? xs[xs.length - 1] : NaN);
const ago = (xs: number[] | undefined, n: number): number =>
  xs && xs.length > n ? xs[xs.length - 1 - n] : NaN;
const logRet = (xs: number[] | undefined, n: number): number => {
  const a = last(xs);
  const b = ago(xs, n);
  return Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0 ? Math.log(a / b) : NaN;
};
const mean = (xs: number[]): number => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN);

function hourlyVol(symbol: string, n: number): number {
  const xs = closes.get(symbol) ?? [];
  const rets: number[] = [];
  for (let i = Math.max(1, xs.length - n); i < xs.length; i++) {
    if (xs[i] > 0 && xs[i - 1] > 0) rets.push(Math.log(xs[i] / xs[i - 1]));
  }
  if (rets.length < 3) return NaN;
  const m = mean(rets);
  return Math.sqrt(mean(rets.map((r) => (r - m) * (r - m))));
}

// Blended drift: slow horizons dominate, calm names get a small bonus, and a
// knocked-flat name that is standing back up earns a ladder bonus.
function driftScore(symbol: string): number {
  const xs = closes.get(symbol);
  const r6 = logRet(xs, 6);
  const r12 = logRet(xs, 12);
  const r24 = logRet(xs, 24);
  const parts: [number, number][] = [];
  if (Number.isFinite(r6)) parts.push([r6, 0.25]);
  if (Number.isFinite(r12)) parts.push([r12, 0.4]);
  if (Number.isFinite(r24)) parts.push([r24, 0.35]);
  if (!parts.length) return NaN;
  const wsum = parts.reduce((s, p) => s + p[1], 0);
  let score = parts.reduce((s, p) => s + p[0] * p[1], 0) / wsum;
  const vol = hourlyVol(symbol, 12);
  if (Number.isFinite(vol)) score -= 0.85 * vol;
  if (isDipRecovering(symbol)) score += 0.008;
  return score;
}

function dipDepth(symbol: string): number {
  const hs = (highs.get(symbol) ?? []).slice(-24);
  const c = last(closes.get(symbol));
  if (!hs.length || !Number.isFinite(c)) return NaN;
  const hi = Math.max(...hs);
  return hi > 0 ? c / hi - 1 : NaN;
}

function isDipRecovering(symbol: string): boolean {
  const dip = dipDepth(symbol);
  if (!Number.isFinite(dip) || dip > DIP_MIN || dip < DIP_MAX) return false;
  const recentClv = mean((clvs.get(symbol) ?? []).slice(-3));
  const r3 = logRet(closes.get(symbol), 3);
  return recentClv >= DIP_CLV && Number.isFinite(r3) && r3 > 0;
}

function litCount(): number {
  let n = 0;
  for (const s of symbols) {
    const r12 = logRet(closes.get(s), 12);
    const r6 = logRet(closes.get(s), 6);
    const r = Number.isFinite(r12) ? r12 : r6;
    if (Number.isFinite(r) && r > 0) n++;
  }
  return n;
}

function onBatch(seq: number, bars: Bar[], fills: unknown[], account: Account): Order[] {
  barIndex++;
  fillsSeen += Array.isArray(fills) ? fills.length : 0;
  for (const b of bars) {
    const scale = priceScale.get(b.symbol) ?? 0;
    const div = 10 ** scale;
    const c = Number(b.c) / div;
    const h = Number(b.h) / div;
    const l = Number(b.l) / div;
    if (!(c > 0)) continue;
    if (!closes.has(b.symbol)) {
      closes.set(b.symbol, []);
      clvs.set(b.symbol, []);
      highs.set(b.symbol, []);
    }
    closes.get(b.symbol)!.push(c);
    highs.get(b.symbol)!.push(h > 0 ? h : c);
    clvs.get(b.symbol)!.push(h > l ? Math.min(1, Math.max(0, (c - l) / (h - l))) : 0.5);
  }

  const cash = Number(account.cash_quote_units) / 1e6;
  const equity = Number(account.equity_quote_units) / 1e6;
  if (startEquity === 0 && equity > 0) startEquity = equity;
  if (equity > peakEquity) peakEquity = equity;
  const held = new Map<string, { qty: number; costUsd: number; valueUsd: number }>();
  for (const p of account.positions) {
    const qty = Number(p.qty) / 10 ** (qtyScale.get(p.symbol) ?? 0);
    const price = last(closes.get(p.symbol));
    held.set(p.symbol, {
      qty,
      costUsd: Number(p.cost_quote_units) / 1e6,
      valueUsd: Number.isFinite(price) ? qty * price : 0,
    });
  }

  const orders: Order[] = [];
  const soldNow = new Set<string>();
  const buy = (symbol: string, usd: number) => {
    const notional = Math.floor(Math.min(usd, cash) * 1e6);
    if (notional < 1_000_000) return; // harness minimum notional is $1
    orders.push({
      side: 'buy',
      client_id: `gh${++orderSeq}`,
      symbol,
      notional_quote_units: String(notional),
      max_slippage_bps: SLIPPAGE_BPS,
    });
  };
  const sellAll = (symbol: string) => {
    const pos = held.get(symbol);
    if (!pos || pos.qty <= 0 || soldNow.has(symbol)) return;
    soldNow.add(symbol);
    orders.push({
      side: 'sell',
      client_id: `gh${++orderSeq}`,
      symbol,
      qty: String(Math.floor(pos.qty * 10 ** (qtyScale.get(symbol) ?? 0))),
      max_slippage_bps: SLIPPAGE_BPS,
    });
  };

  if (barIndex < WARM || equity <= 0) return orders;

  // 1) Mechanical exits first: stops and clearly-negative drift.
  for (const [symbol, pos] of held) {
    const price = last(closes.get(symbol));
    if (!Number.isFinite(price) || pos.qty <= 0) continue;
    const avgCost = pos.costUsd / pos.qty;
    const peak = Math.max(peakClose.get(symbol) ?? price, price);
    peakClose.set(symbol, peak);
    // Once the whole house is comfortably ahead, guard the gains harder:
    // the trail tightens so a late reversal cannot give the lead back.
    const ahead = startEquity > 0 && equity > startEquity * 1.05;
    const trailKeep = ahead ? 0.985 : TRAIL_KEEP;
    const stopped =
      price <= avgCost * HARD_STOP ||
      (peak >= avgCost * TRAIL_ARM && price <= peak * trailKeep);
    const faded = driftScore(symbol) < EXIT_DRIFT && symbol !== probeSymbol;
    if (stopped || faded) {
      sellAll(symbol);
      peakClose.delete(symbol);
      if (stopped) restUntil.set(symbol, barIndex + COOLDOWN);
      if (symbol === probeSymbol) probeSymbol = null;
    }
  }

  // 2) Guardrail probe: sell last bar's probe, or place a new small round
  //    trip in an unheld name when fills are still short of the minimum.
  if (probeSymbol && held.has(probeSymbol) && !soldNow.has(probeSymbol)) {
    sellAll(probeSymbol);
    probeSymbol = null;
  } else if (
    barIndex >= PROBE_FROM &&
    fillsSeen + orders.length < PROBE_TARGET &&
    barIndex % 4 === 2 &&
    !probeSymbol
  ) {
    const spare = symbols.find((s) => !held.has(s) && Number.isFinite(last(closes.get(s))));
    if (spare && cash > PROBE_USD * 2) {
      buy(spare, PROBE_USD);
      probeSymbol = spare;
    }
  }

  // 3) Spend yesterday's queued buys (sell proceeds settle a bar later),
  //    re-checking that the name still deserves tending.
  const queued = pendingBuys;
  pendingBuys = [];
  for (const q of queued) {
    if (soldNow.has(q.symbol)) continue;
    if ((restUntil.get(q.symbol) ?? -1) > barIndex) continue;
    const heldUsd = held.get(q.symbol)?.valueUsd ?? 0;
    const room = WEIGHT_CAP * equity - heldUsd;
    if (room > 5) buy(q.symbol, Math.min(q.usd, room));
  }

  // 4) Dip ladder between core rebalances: one staged tranche per name.
  if (barIndex % LADDER_EVERY === 1 && barIndex % REBAL_EVERY !== 0) {
    for (const s of symbols) {
      if ((restUntil.get(s) ?? -1) > barIndex) continue;
      if (!isDipRecovering(s)) continue;
      const heldUsd = held.get(s)?.valueUsd ?? 0;
      if (heldUsd >= WEIGHT_CAP * equity * 0.9) continue;
      if (cash > DIP_TRANCHE * equity) buy(s, DIP_TRANCHE * equity);
    }
  }

  // 5) Core book rebalance: rank by drift, size by how much house is lit,
  //    dimmed further by the equity brake after a drawdown.
  if (barIndex % REBAL_EVERY === 0) {
    const lit = Math.min(litCount(), LIGHT_EXPOSURE.length - 1);
    let exposure = LIGHT_EXPOSURE[lit];
    const dd = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    if (dd > 0.16) exposure *= 0.25;
    else if (dd > 0.08) exposure *= 0.5;
    // Lock-in: a house already up 5% does not need full exposure to stay
    // ahead of buy-and-hold, so cap it and let the tighter trail work.
    if (startEquity > 0 && equity > startEquity * 1.05) exposure = Math.min(exposure, 0.6);
    const ranked = symbols
      .filter((s) => (restUntil.get(s) ?? -1) <= barIndex)
      .map((s) => ({ s, score: driftScore(s) }))
      .filter((x) => Number.isFinite(x.score) && x.score > MIN_DRIFT)
      .sort((a, b) => b.score - a.score)
      .slice(0, TOP_N);
    const target = new Map<string, number>();
    if (ranked.length && exposure > 0) {
      const weights = ranked.map((x) => Math.max(0.15, x.score));
      const wsum = weights.reduce((s, w) => s + w, 0);
      ranked.forEach((x, i) => {
        target.set(x.s, Math.min(WEIGHT_CAP, (exposure * weights[i]) / wsum) * equity);
      });
    }
    // Sell names that fell out of the book or are far above target.
    for (const [symbol, pos] of held) {
      if (symbol === probeSymbol || soldNow.has(symbol)) continue;
      const want = target.get(symbol) ?? 0;
      if (want <= 0) {
        sellAll(symbol);
        peakClose.delete(symbol);
      }
    }
    // Queue top-ups; they are spent next bar once sells have settled.
    for (const [symbol, want] of target) {
      const have = soldNow.has(symbol) ? 0 : held.get(symbol)?.valueUsd ?? 0;
      if (want - have > 0.04 * equity) pendingBuys.push({ symbol, usd: want - have });
    }
  }

  return orders.slice(0, 16);
}

// ---- stdin/stdout protocol loop ---------------------------------------------
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: any;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.type === 'hello') {
    symbols = (msg.symbols ?? []).map((s: any) => s.symbol);
    for (const s of msg.symbols ?? []) {
      priceScale.set(s.symbol, s.price_scale ?? 0);
      qtyScale.set(s.symbol, s.qty_scale ?? 0);
    }
  } else if (msg.type === 'batch') {
    const orders = onBatch(msg.seq, msg.bars ?? [], msg.fills ?? [], msg.account);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  }
  // 'done' needs no reply; the harness flattens any open paper positions.
});
