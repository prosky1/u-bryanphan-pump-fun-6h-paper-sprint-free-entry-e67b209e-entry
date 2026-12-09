// Dip-recovery + early-snipe paper trader for the pumpfun-replay template.
//
// Local replay work on the dev window showed that chasing a burst after it
// has already printed loses money once the two-slot fill latency and curve
// fees are counted: the fill lands near the local top and the exit lands in
// the dump. Two quieter setups survived that friction. First, coins that
// once carried a large real SOL reserve and have since fallen to a small
// fraction of that peak sometimes bounce when fresh buy flow returns.
// Second, very young coins in a narrow low-reserve band with one-sided buy
// flow occasionally run, and a tiny clip caps the many small losses. A
// third, even smaller tier only trades until twenty distinct round trips
// are banked for the guardrail. A position may scale with further capped
// clips to three times its first target while buy flow stays positive.
// Exits are mechanical (take-profit, trailing stop, hard stop,
// momentum death, time stop), and no re-entry. Everything is deterministic:
// decisions depend only on the event stream.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const WINDOW_SLOTS = 45;
const FEE_HAIRCUT = 0.987;

type Tier = 'dip' | 'snipe';

interface FlowTick {
  slot: number;
  signedSol: number;
  user: string;
  isBuy: boolean;
}

interface CoinWatch {
  createdSlot: number | null;
  ticks: FlowTick[];
  peakReserveSol: number;
  entries: number;
}

interface HeldInfo {
  tier: Tier;
  firstBuySlot: number;
  entryReserveSol: number;
  entryPrice: number;
  peakPrice: number;
  targetSol: number;
}

const watch = new Map<string, CoinWatch>();
const held = new Map<string, HeldInfo>();
const boughtEnough = new Set<string>();
const roundTripped = new Set<string>();

function watchOf(mint: string): CoinWatch {
  let w = watch.get(mint);
  if (w === undefined) {
    w = { createdSlot: null, ticks: [], peakReserveSol: 0, entries: 0 };
    watch.set(mint, w);
  }
  return w;
}

interface Flow {
  netSol: number;
  buyCount: number;
  sellCount: number;
  distinctBuyers: number;
}

function recentFlow(w: CoinWatch, nowSlot: number): Flow {
  let net = 0;
  let buys = 0;
  let sells = 0;
  const buyers = new Set<string>();
  for (const t of w.ticks) {
    if (t.slot < nowSlot - WINDOW_SLOTS) continue;
    net += t.signedSol;
    if (t.isBuy) {
      buys += 1;
      buyers.add(t.user);
    } else {
      sells += 1;
    }
  }
  return { netSol: net, buyCount: buys, sellCount: sells, distinctBuyers: buyers.size };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const caps = state.hello.caps;
    const txFee = state.txFeeLamports();
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && BigInt(f.quote_lamports) >= LAMPORTS_PER_SOL / 100n) boughtEnough.add(f.mint);
      if (f.side === 'sell' && boughtEnough.has(f.mint)) roundTripped.add(f.mint);
    }

    for (const e of batch.events) {
      touched.add(e.mint);
      const w = watchOf(e.mint);
      if (e.event === 'CreateEvent') {
        w.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const amount = Number(BigInt(e.quote_amount)) / SOL;
        w.ticks.push({ slot: e.slot, signedSol: e.is_buy ? amount : -amount, user: e.user, isBuy: e.is_buy });
        if (w.ticks.length > 300) w.ticks.splice(0, w.ticks.length - 300);
        const reserve = Number(BigInt(e.real_quote_reserves)) / SOL;
        if (reserve > w.peakReserveSol) w.peakReserveSol = reserve;
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    const priceOf = (mint: string): number => {
      const c = state.curves.get(mint);
      if (c === undefined || c.virtual_token_reserves === 0n) return 0;
      return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
    };
    const reserveOf = (mint: string): number => {
      const c = state.curves.get(mint);
      return c === undefined ? 0 : Number(c.real_quote_reserves) / SOL;
    };
    const liquidationSol = (mint: string, tokens: bigint): number => {
      const c = state.curves.get(mint);
      if (c === undefined || tokens === 0n) return 0;
      const vq = Number(c.virtual_quote_reserves) / SOL;
      const vt = Number(c.virtual_token_reserves);
      const t = Number(tokens);
      if (vt <= 0 || t <= 0) return 0;
      return vq * (t / (vt + t)) * FEE_HAIRCUT;
    };

    // ---- exits ----
    for (const [mint, pos] of state.positions) {
      const info = held.get(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
      const price = priceOf(mint);
      const reserve = reserveOf(mint);
      const costSol = Number(pos.cost_lamports) / SOL;
      const valueSol = liquidationSol(mint, pos.token_amount);
      if (info !== undefined && price > info.peakPrice) info.peakPrice = price;

      let exit = false;
      if (info !== undefined) {
        const age = slot - info.firstBuySlot;
        const gain = costSol > 0 ? valueSol / costSol : 1;
        const flow = recentFlow(watchOf(mint), slot);
        if (info.tier === 'dip') {
          if (gain > 1.3) exit = true;
          if (info.peakPrice > info.entryPrice * 1.15 && price < info.peakPrice * 0.9) exit = true;
          if (valueSol < costSol * 0.82) exit = true;
          if (age > 60 && reserve < info.entryReserveSol * 1.05 && flow.netSol <= 0) exit = true;
        } else {
          const trail = gain > 2 ? 0.8 : 0.7;
          if (gain > 1.6) exit = true;
          if (info.peakPrice > info.entryPrice * 1.15 && price < info.peakPrice * trail) exit = true;
          if (valueSol < costSol * 0.65) exit = true;
          if (age > 150 && reserve < info.entryReserveSol * 1.05 && flow.netSol <= 0) exit = true;
        }
        if (age > 1200 && gain < 1.5) exit = true;
      } else if (valueSol > 0 && valueSol < costSol * 0.6) {
        exit = true;
      }
      if (exit && orders.length < caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        held.delete(mint);
      }
    }

    // ---- entries: one capped clip per coin, never pyramided ----
    let freeCash = state.freeCashLamports();
    let slotsFree = caps.max_open_positions - state.committedPositionCount();
    const breadthBanked = roundTripped.size + [...boughtEnough].filter((m) => state.positions.has(m)).length;

    interface Candidate {
      mint: string;
      score: number;
      targetSol: number;
      tier: Tier;
      reserve: number;
      price: number;
    }
    const candidates: Candidate[] = [];

    for (const mint of touched) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const w = watchOf(mint);
      const reserve = reserveOf(mint);
      const flow = recentFlow(w, slot);
      const trades = flow.buyCount + flow.sellCount;
      const buyShare = trades > 0 ? flow.buyCount / trades : 0;
      const age = w.createdSlot === null ? 0 : slot - w.createdSlot;
      const price = priceOf(mint);

      // Scale a confirmed position with further capped clips, up to three
      // times its first-clip target, only while buy flow stays positive.
      const info = held.get(mint);
      if (info !== undefined || state.positions.has(mint)) {
        const pos = state.positions.get(mint);
        const costSol = pos === undefined ? 0 : Number(pos.cost_lamports) / SOL;
        if (
          info !== undefined &&
          !pendingMints.has(mint) &&
          costSol < info.targetSol * 3 &&
          flow.netSol > 0 &&
          reserve <= 60
        ) {
          candidates.push({ mint, score: 40 + flow.netSol, targetSol: info.targetSol * 3, tier: info.tier, reserve, price });
        }
        continue;
      }
      if (pendingMints.has(mint) || w.entries >= 1) continue;

      if (
        w.peakReserveSol >= 45 &&
        reserve >= 8 &&
        reserve <= 60 &&
        reserve <= w.peakReserveSol * 0.25 &&
        flow.netSol >= 0.2 &&
        buyShare >= 0.55 &&
        flow.distinctBuyers >= 3
      ) {
        candidates.push({ mint, score: 50 + flow.netSol, targetSol: 0.18, tier: 'dip', reserve, price });
      } else if (
        reserve >= 2 &&
        reserve <= 3.5 &&
        flow.netSol >= 0.4 &&
        buyShare >= 0.85 &&
        flow.distinctBuyers >= 4 &&
        trades >= 5 &&
        age <= 600
      ) {
        candidates.push({ mint, score: 10 + flow.netSol, targetSol: 0.035, tier: 'snipe', reserve, price });
      } else if (
        breadthBanked < 20 &&
        slotsFree > 2 &&
        reserve >= 2 &&
        reserve <= 5 &&
        flow.netSol >= 0.3 &&
        buyShare >= 0.6 &&
        flow.distinctBuyers >= 3 &&
        trades >= 4
      ) {
        candidates.push({ mint, score: 5 + flow.netSol, targetSol: 0.025, tier: 'snipe', reserve, price });
      }
    }

    candidates.sort((a, b) => b.score - a.score);
    for (const cand of candidates) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const isHeld = held.has(cand.mint);
      if (!isHeld && slotsFree <= 0) continue;
      const cap = state.maxBuyLamports(cand.mint);
      if (cap < LAMPORTS_PER_SOL / 50n) continue;
      const pos = state.positions.get(cand.mint);
      const costSol = pos === undefined ? 0 : Number(pos.cost_lamports) / SOL;
      const roomSol = cand.targetSol - costSol;
      if (roomSol <= 0) continue;
      const room = BigInt(Math.floor(roomSol * SOL));
      let amount = cap < room ? cap : room;
      const cushion = LAMPORTS_PER_SOL / 4n;
      if (freeCash - cushion < amount + txFee) amount = freeCash - cushion - txFee;
      if (amount < LAMPORTS_PER_SOL / 50n) continue;
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: 1500 });
      freeCash -= amount + txFee;
      if (!isHeld) {
        slotsFree -= 1;
        watchOf(cand.mint).entries += 1;
        held.set(cand.mint, {
          tier: cand.tier,
          firstBuySlot: slot,
          entryReserveSol: cand.reserve,
          entryPrice: cand.price,
          peakPrice: cand.price,
          targetSol: cand.targetSol,
        });
      }
    }

    return orders;
  },
});
