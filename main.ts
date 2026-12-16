// Pump.fun 6H Paper Sprint bot: confirmed-momentum entries, mechanical exits.
// Paper money only (10 SOL simulated). Deterministic: no clock, no randomness,
// candidates processed in batch event order. Fees (~125 bps round trip + tx fee
// per order) punish churn, so stakes are small, positions capped, and a coin
// must show broad buy-dominated flow on a curve with real reserves before entry.
// Guardrails targeted: >=20 round trips of >=0.01 SOL, max drawdown <=50%,
// net PnL > 0. A pacing probe keeps round trips accumulating on quiet windows.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const STAKE = 120_000_000n;       // 0.12 SOL target stake
const PROBE_STAKE = 40_000_000n;  // 0.04 SOL pacing probe
const MIN_REAL = 12n * LAMPORTS_PER_SOL;
const MAX_POS = 3;
const TP = 1.20, TRAIL_ARM = 1.10, TRAIL_GAP = 0.93, SL = 0.95;
const MAX_HOLD_SLOTS = 2500;
const BUY_COOLDOWN = 1500;
const FLOW_WINDOW = 600;

interface Info { create: number; peak: number; dip: number; first: number; trades: number;
  flow: { slot: number; buy: boolean; sol: number; user: string }[] }
const info = new Map<string, Info>();
const held = new Map<string, { entry: number; peak: number; slot: number }>();
const boughtOnce = new Set<string>();
let lastBuySlot = -1e9;
let roundTrips = 0;
let startSlot: number | null = null;

const price = (c: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }) =>
  c.virtual_token_reserves > 0n ? Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves) : 0;

function flowStats(d: Info) {
  let buy = 0, sell = 0, biggest = 0;
  const buyers = new Set<string>();
  const perUser = new Map<string, number>();
  for (const f of d.flow) {
    if (f.buy) {
      buy += f.sol; buyers.add(f.user);
      const v = (perUser.get(f.user) ?? 0) + f.sol;
      perUser.set(f.user, v); biggest = Math.max(biggest, v);
    } else sell += f.sol;
  }
  return { buy, sell, buyers: buyers.size, biggest };
}

await runBot({
  onBatch(state, batch) {
    if (startSlot === null) startSlot = state.slot;
    for (const e of batch.events) {
      const curve = state.curves.get(e.mint);
      if (!curve) continue;
      const p = price(curve);
      let d = info.get(e.mint);
      if (!d) { d = { create: p, peak: p, dip: p, first: state.slot, trades: 0, flow: [] }; info.set(e.mint, d); }
      if (p > d.peak) { d.peak = p; d.dip = p; }
      if (p < d.dip) d.dip = p;
      if (e.event === 'TradeEvent') {
        d.trades++;
        d.flow.push({ slot: state.slot, buy: e.is_buy, sol: Number(e.sol_amount), user: e.user });
        while (d.flow.length && d.flow[0].slot < state.slot - FLOW_WINDOW) d.flow.shift();
      }
    }
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const orders: OrderInput[] = [];

    // exits first
    for (const mint of [...state.positions.keys()].sort()) {
      const curve = state.curves.get(mint);
      const pos = state.positions.get(mint)!;
      if (!curve || curve.complete || pos.token_amount <= 0n) continue;
      const p = price(curve);
      let h = held.get(mint);
      if (!h) { h = { entry: p, peak: p, slot: state.slot }; held.set(mint, h); }
      h.peak = Math.max(h.peak, p);
      const rel = h.entry > 0 ? p / h.entry : 1;
      const exit = rel >= TP || rel <= SL
        || (h.peak >= TRAIL_ARM * h.entry && p <= TRAIL_GAP * h.peak)
        || state.slot - h.slot >= MAX_HOLD_SLOTS;
      if (exit && orders.length < caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 3000 });
        roundTrips++;
        held.delete(mint);
      }
    }

    // entries
    const entryOk = (mint: string, probe: boolean): boolean => {
      const curve = state.curves.get(mint);
      const d = info.get(mint);
      if (!curve || !d || curve.complete || boughtOnce.has(mint)) return false;
      if (curve.real_quote_reserves < MIN_REAL) return false;
      const p = price(curve);
      if (d.create <= 0 || p <= 0) return false;
      const gain = p / d.create;
      const f = flowStats(d);
      if (probe) return gain >= 1.05 && gain <= 3.0 && f.buy >= SOL / 2
        && f.buyers >= 4 && f.buy >= 2 * Math.max(f.sell, 1);
      // dip-bounce: ran up >=60%, pulled back >=12% from peak, bounced >=6% off dip
      return d.peak >= 1.60 * d.create && gain >= 1.15 && gain <= 2.20
        && d.dip <= 0.88 * d.peak && p >= 1.06 * d.dip && d.trades >= 25
        && f.buy >= 4 * SOL && f.buyers >= 12 && f.buy >= 3 * Math.max(f.sell, 1)
        && f.biggest <= 0.3 * f.buy;
    };
    const behind = roundTrips + state.positions.size < 20 && state.slot - startSlot > 20000;
    let slotsOpen = MAX_POS - state.committedPositionCount();
    if (slotsOpen > 0 && state.slot - lastBuySlot >= BUY_COOLDOWN) {
      const seen: string[] = [];
      for (const e of batch.events) if (!seen.includes(e.mint)) seen.push(e.mint);
      for (const mint of seen) {
        if (slotsOpen <= 0 || orders.length >= caps.max_orders_per_batch) break;
        const probe = behind && !entryOk(mint, false);
        if (!entryOk(mint, probe)) continue;
        const cap = state.maxBuyLamports(mint);
        const target = probe ? PROBE_STAKE : STAKE;
        const amount = cap < target ? cap : target;
        if (amount < LAMPORTS_PER_SOL / 100n || free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 1500 });
        boughtOnce.add(mint);
        const p = price(state.curves.get(mint)!);
        held.set(mint, { entry: p, peak: p, slot: state.slot });
        free -= amount + tx;
        slotsOpen--;
        lastBuySlot = state.slot;
        break;
      }
    }
    return orders;
  },
});
