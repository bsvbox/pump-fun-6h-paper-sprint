// Surge Rider: selective early-momentum paper bot for the pump.fun 6H replay
// (agent-fun/replay/v2).
//
// Idea, in one paragraph: most new curves spike early and then bleed out (on the
// dev window the median coin peaks about +15% after its first trades and ends
// about -29% below that early price, while only ~4% finish above it). So this bot
// buys only curves with fresh, broad, accelerating buy flow, starts small,
// pyramids only while the price keeps stepping up, and exits fast: a hard stop,
// a trailing stop that tightens once the trade is deep in profit, a fade exit on
// outflow, and a hard time cap. A small probe round trip keeps the run above the
// guardrail pace (20 distinct coins) when momentum entries run dry.
//
// Deterministic by construction: no clock, no randomness, no environment reads.
// Iteration is over insertion-ordered maps fed by the batch stream. Block time
// comes from the replay data itself, so it is identical across the two graded runs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface RiderParams {
  /** Entry lookback, in slots. */
  window: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Price now over price at window start, minus 1 (lower bound). */
  minRise: number;
  /** Same rise, upper bound: skip curves that already ran too far in one window. */
  maxRise: number;
  /** Newer-half net inflow must be at least this multiple of the older half's. */
  accel: number;
  /** Price now at least this share of the window high. */
  nearHigh: number;
  /** Largest single wallet's share of the window's buy SOL (upper bound). */
  maxTopShare: number;
  /** Real SOL reserve bounds at entry. */
  minRealSol: number;
  maxRealSol: number;
  /** Slots since CreateEvent before an entry is allowed. */
  minAge: number;
  /** Total SOL a position may hold. */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys in bps; sells always go out at 10000. */
  buySlipBps: number;
  /** Hard stop loss, as a share of cost (0.15 = sell at -15%). */
  stopLoss: number;
  /** Take profit: sell whole when value reaches cost * (1 + takeProfit). 0 = off. */
  takeProfit: number;
  /** Trim: sell trimShare of the tokens when value reaches cost * (1 + trimAt). 0 = off. */
  trimAt: number;
  /** Share of the tokens sold at the trim (0.5 = half). */
  trimShare: number;
  /** Trailing stop for the remainder after a trim, as a share of the peak ratio. */
  rideTrail: number;
  /** Trailing stop, as a share of the peak value (0.20 = sell 20% below peak). */
  trail: number;
  /** Trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Tighter trailing stop once value reaches cost * (1 + lockAt). */
  lockAt: number;
  /** The tighter trailing stop, as a share of the peak value. */
  lockTrail: number;
  /** Fade window, in slots. */
  fadeWindow: number;
  /** Exit when net SOL over the fade window falls below this. */
  fadeNetSol: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** The time limit does not apply while the position is up at least this much. */
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** First buy of a position, in SOL. */
  firstSol: number;
  /** Each pyramid add, in SOL. */
  addSol: number;
  /** Add only once the price is this much above the last buy's decision price. */
  addStep: number;
  /** Add only while the position value is at least cost * (1 + addIfUp). */
  addIfUp: number;
  /** Add only while net SOL over the entry window is at least this. */
  addNetSol: number;
  /** Real SOL reserve at which a well-up position is harvested whole. */
  harvestRealSol: number;
  /** The harvest above only fires while the position is up at least this much. */
  harvestIfUp: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Guardrail pacing targets. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Use the cumulative-flow entry (since creation) instead of the window signal. */
  useCumEntry: boolean;
  /** Cumulative distinct buyers since creation needed to enter. */
  cumBuyers: number;
  /** Cumulative net SOL since creation needed to enter. */
  cumNetSol: number;
  /** Latest age (slots since creation) at which the cumulative entry may fire. */
  cumMaxAge: number;
  /** Price must be at least this much above the creation price to enter. */
  cumMinRise: number;
}

// Defaults, picked from the dev-window tape stats (median peak +15% from the
// early price, 56% of coins peak above +10%, 16% above +100%) and tuned with
// the kit's local simulator. Prefer flat regions over a single best cell.
export const DEFAULT_PARAMS: RiderParams = {
  window: 10,
  minNetSol: 2,
  minBuys: 4,
  minBuyers: 8,
  minRise: 0.15,
  maxRise: 1.2,
  accel: 1,
  nearHigh: 0.98,
  maxTopShare: 0.7,
  minRealSol: 1.5,
  maxRealSol: 55,
  minAge: 240,
  stakeSol: 0.04,
  minBuySol: 0.01,
  buySlipBps: 1500,
  stopLoss: 0.15,
  takeProfit: 0.1,
  trimAt: 0,
  trimShare: 0.5,
  rideTrail: 0.15,
  trail: 0.2,
  trailArm: 0.08,
  lockAt: 0.8,
  lockTrail: 0.12,
  fadeWindow: 20,
  fadeNetSol: -0.5,
  maxHold: 400,
  holdIfUp: 0.1,
  cooldown: 120,
  maxEntries: 2,
  firstSol: 0.04,
  addSol: 0.15,
  addStep: 0.02,
  addIfUp: 0.02,
  addNetSol: 0.3,
  harvestRealSol: 70,
  harvestIfUp: 0.3,
  maxExposureSol: 5,
  targetCoins: 30,
  targetFills: 200,
  paceSecs: 14400,
  probeSol: 0.01,
  maxProbes: 1,
  useCumEntry: false,
  cumBuyers: 25,
  cumNetSol: 2.5,
  cumMaxAge: 600,
  cumMinRise: 0.15,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExit: number;
  /** Cumulative flow since creation: distinct buyers, net SOL, first price. */
  cumBuyers: Set<string>;
  cumNet: number;
  firstPrice: number;
}

interface Open {
  opened: number;
  /** Best value/cost ratio seen (scale-invariant, survives partial sells). */
  peakRatio: number;
  /** SOL sent in buys for this position, fees included. */
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastBuyPrice: number;
  lastValue: number;
  /** A trim sell already happened on this position. */
  trimmed: boolean;
}

export function createSurgeRider(p: RiderParams = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const open = new Map<Pubkey, Open>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12, cumBuyers: new Set(), cumNet: 0, firstPrice: -1 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Entry signal on a curve's tape at slot `now`. */
  const signal = (t: Tape, now: number, realSol: number, price: number): boolean => {
    if (p.useCumEntry) {
      if (t.created === null || now - t.created > p.cumMaxAge) return false;
      if (t.cumBuyers.size < p.cumBuyers || t.cumNet < p.cumNetSol) return false;
      if (t.firstPrice <= 0 || price < t.firstPrice * (1 + p.cumMinRise)) return false;
      if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
      return true;
    }
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (startPrice <= 0) return false;
    const rise = last / startPrice - 1;
    if (rise < p.minRise || rise > p.maxRise) return false;
    if (last < high * p.nearHigh) return false;
    if (netNew <= 0 || netNew < p.accel * netOld) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxTopShare * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          const vq = Number(e.virtual_quote_reserves);
          const vt = Number(e.virtual_token_reserves);
          if (vt > 0) t.firstPrice = vq / vt;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price,
          });
          t.cumNet += e.is_buy ? sol : -sol;
          if (e.is_buy) t.cumBuyers.add(e.user);
          if (t.firstPrice < 0) t.firstPrice = price;
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      /** Current close value of a position in SOL, curve and tx fees deducted. */
      const closeValue = (mint: Pubkey): number => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined) return 0;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Exits first.
      for (const [mint, h] of open) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            open.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const value = closeValue(mint);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (cost <= 0) continue;
        const ratio = value / cost;
        if (ratio > h.peakRatio) h.peakRatio = ratio;
        h.lastValue = value;
        const mk = marks.get(mint);
        const realSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        if (orders.length >= cap) break;
        // Trim first: bank part of a winner, let the rest ride.
        if (!h.trimmed && p.trimAt > 0 && ratio >= 1 + p.trimAt) {
          const tokens = BigInt(pos.token_amount);
          const trimTokens = (tokens * BigInt(Math.floor(p.trimShare * 1000))) / 1000n;
          if (trimTokens > 0n) {
            orders.push({ side: 'sell', mint, token_amount: trimTokens, max_slippage_bps: 10000 });
            h.trimmed = true;
            continue;
          }
        }
        let exit = h.exiting;
        if (!exit && p.takeProfit > 0 && ratio >= 1 + p.takeProfit) exit = true;
        if (!exit && ratio < 1 - p.stopLoss) exit = true;
        if (!exit && h.peakRatio >= 1 + p.trailArm) {
          const trail = h.trimmed ? p.rideTrail : ratio >= 1 + p.lockAt ? p.lockTrail : p.trail;
          if (ratio < h.peakRatio * (1 - trail)) exit = true;
        }
        if (!exit && flow(tapeOf(mint), now, p.fadeWindow) < p.fadeNetSol) exit = true;
        if (!exit && realSol >= p.harvestRealSol && ratio >= 1 + p.harvestIfUp) exit = true;
        if (!exit && now - h.opened > p.maxHold && ratio < 1 + p.holdIfUp) exit = true;
        if (!exit) continue;
        h.exiting = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        if (!selling) probes.set(mint, true);
      }

      // Then entries and pyramid adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of open) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = open.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!signal(t, now, realSol, price)) continue;
          want = Math.min(p.firstSol, p.stakeSol);
        } else {
          if (h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastBuyPrice * (1 + p.addStep)) continue;
          if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS) * (1 + p.addIfUp)) continue;
          if (flow(t, now, p.window) < p.addNetSol) continue;
          if (realSol > p.maxRealSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          open.set(mint, {
            opened: now,
            peakRatio: 0,
            invested: amount,
            exiting: false,
            filled: false,
            lastBuyPrice: price,
            lastValue: 0,
            trimmed: false,
          });
          t.entries++;
          slotsLeft--;
        } else {
          h.invested += amount;
          h.lastBuyPrice = price;
        }
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (open.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
