// Third Wind — early-survivor momentum for the pump.fun bonding-curve replay
// (agent-fun/replay/v2), built for make.fun's Pump.fun 6H Paper Sprint (Dec 14).
//
// The final phase runs on a fresh 6h window nobody has seen, so this bot is tuned
// for robustness rather than for squeezing the dev window: in a dead window it
// should bleed only the small cost of guardrail probes, and in a live window it
// should catch the runner early and ride it without giving the gains back.
//
// Premise: most pump.fun curves die within minutes of creation (bundled launches
// dumped on late buyers). The survivors still pulling broad, accelerating buy flow
// a thousand slots in are the ones with a second wind. This bot buys only those,
// starts small, adds only into strength, and holds through noise: exits are
// structural (creator sells, a big recorded sell, a trailing stop, a stall, a time
// stop), never one quiet window, because leaving on the first flow fade kills the
// rare runners that pay for everything.
//
// Entry, all on the curve's own tape over the last `window` slots:
//   - age since CreateEvent inside [minAge, maxAge] slots, real SOL in [minRqSol, maxRqSol]
//   - net inflow >= minNetSol from >= minBuys buys by >= minBuyers distinct wallets,
//     buys >= minBuyShare of window volume, no wallet above maxBuyerShare of buy SOL
//   - price up [minPriceUp, maxPriceUp] over the window, at >= nearHigh of the window
//     high, between minVsCreate and maxVsCreate versus the create price
//   - acceleration: newer-half net inflow positive and >= accel x the older half
//   - the creator has not sold (skipDevSold); a second entry on the same coin needs
//     reentryExtraBuyers more distinct buyers than the first
// Candidates rank by newer-half net inflow, mint id breaking ties.
//
// Sizing: initialSol first, addSol adds while price steps up and the position is not
// underwater, stakeSol per coin at most. Every buy respects the harness
// 1%-of-real-reserve cap and maxExposureSol across open positions.
//
// Exits sell the whole position on the first trigger: creator sells, stop loss,
// trailing stop (wider while riding at/above rideRqSol real SOL), bank at takeProfit
// once flow is no longer positive, a single recorded sell >= bigSellSol, a stall, or
// the time stop. A flow-fade exit exists but ships off.
//
// Guardrails: equity drawdown past ddHalt halts new entries until it recovers below
// ddResume. The run must round-trip >= 0.01 SOL on >= 20 coins, so the bot paces
// toward targetCoins round-tripped coins over paceSecs of block time with probeSol
// round trips on liquid curves; main-strategy trips count too. A buy whose fill
// fails or is rejected is re-issued while flow stays positive (the final phase's
// failed-tx draw is seeded in secret, so a runner entry must survive one bad draw).
//
// Chosen cell (dev window, kit engine port): minBuyers 15, initialSol 0.10,
// stakeSol 1.25 — full 24h net +0.9707 SOL, ex-best-coin -0.0173, max drawdown
// 3.9%, 25 round trips; independent 6h slices -0.0173/+0.0007/-0.0144/+0.9734,
// live-slice ex-best -0.0023; flat under failed-tx key spread and 2x fees
// (+0.9034). Dead-window bleed is probe cost only (~0.017 SOL).
//
// Deterministic: no clock, no randomness; insertion-ordered maps fed by the batch
// stream, explicit mint-id tie-breaks everywhere order could matter.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number;
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  reentryExtraBuyers: number;
  minPriceUp: number;
  maxPriceUp: number;
  accel: number;
  nearHigh: number;
  maxBuyerShare: number;
  minBuyShare: number;
  minRqSol: number;
  maxRqSol: number;
  minAge: number;
  maxAge: number;
  minVsCreate: number;
  maxVsCreate: number;
  skipDevSold: boolean;
  stakeSol: number;
  initialSol: number;
  addSol: number;
  addStep: number;
  addIfUp: number;
  minBuySol: number;
  buySlipBps: number;
  stopLoss: number;
  trail: number;
  trailArm: number;
  takeProfit: number;
  fadeWindow: number;
  fadeNetSol: number;
  minHold: number;
  bigSellSol: number;
  stallSlots: number;
  stallMin: number;
  maxHold: number;
  holdIfUp: number;
  cooldown: number;
  maxEntries: number;
  maxMain: number;
  maxExposureSol: number;
  ddHalt: number;
  ddResume: number;
  rideRqSol: number;
  trailRide: number;
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 30,
  minNetSol: 2.5,
  minBuys: 3,
  // 15 distinct buyers in the 30-slot window: on the dev window the 12-14 buyer
  // entries were the losers; the 15-buyer gate keeps the runner and drops them.
  minBuyers: 15,
  reentryExtraBuyers: 3,
  minPriceUp: 0.03,
  maxPriceUp: 1.2,
  accel: 1,
  nearHigh: 0.95,
  maxBuyerShare: 0.45,
  minBuyShare: 0.8,
  minRqSol: 3,
  maxRqSol: 84,
  minAge: 1000,
  maxAge: 20000,
  minVsCreate: -1,
  maxVsCreate: 1,
  skipDevSold: true,
  stakeSol: 1.25,
  initialSol: 0.1,
  addSol: 0.4,
  addStep: 0.02,
  addIfUp: -0.02,
  minBuySol: 0.01,
  buySlipBps: 1500,
  stopLoss: 0.25,
  trail: 0.25,
  trailArm: 0.04,
  takeProfit: 0.7,
  fadeWindow: 15,
  fadeNetSol: 1000,
  minHold: 20,
  bigSellSol: 2,
  stallSlots: 500,
  stallMin: 0.02,
  maxHold: 1750,
  holdIfUp: 0.3,
  cooldown: 200,
  maxEntries: 2,
  maxMain: 4,
  maxExposureSol: 5.25,
  ddHalt: 0.15,
  ddResume: 0.08,
  rideRqSol: 55,
  trailRide: 0.35,
  // Guardrail pacing: 24 coins at 0.0105 SOL probes — a 4-coin margin over the
  // 20-coin bar; dead-window bleed is almost all this probe cost (~0.017 SOL).
  targetCoins: 24,
  paceSecs: 21_600,
  probeSol: 0.0105,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface TradeRec {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  createPrice: number;
  creator: string;
  devSold: boolean;
  trades: TradeRec[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
  retryBuy: boolean;
  lastBuySol: number;
}

interface WindowStats {
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  topBuyerShare: number;
  netOld: number;
  netNew: number;
  up: number;
  nearHighOk: boolean;
  last: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  // Submit-turn hardening (behavior-preserving for the shipped cell): refuse
  // parameter sets that cannot trade safely instead of silently mis-sizing.
  if (!(p.stakeSol > 0) || !(p.initialSol > 0) || p.initialSol > p.stakeSol) {
    throw new Error('invalid sizing: need 0 < initialSol <= stakeSol');
  }
  if (!(p.maxExposureSol >= p.stakeSol) || !(p.probeSol > 0) || p.targetCoins < 20) {
    throw new Error('invalid exposure/probe params: guardrail bar is 20 coins');
  }
  if (!(p.stopLoss > 0 && p.stopLoss < 1) || !(p.trail > 0 && p.trail < 1)) {
    throw new Error('invalid exit params: stopLoss/trail must be fractions in (0,1)');
  }
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Set<Pubkey>();
  const boughtCoins = new Set<Pubkey>();
  const roundTripped = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let peakEquity = 0;
  let halted = false;
  const keep = Math.max(p.window, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, createPrice: 0, creator: '', devSold: false, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  const netFlow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  const windowStats = (t: Tape, now: number): WindowStats | null => {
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
      } else sellSol += tr.sol;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (startPrice <= 0 || last <= 0) return null;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    return {
      buySol,
      sellSol,
      buys,
      buyers: byUser.size,
      topBuyerShare: buySol > 0 ? top / buySol : 1,
      netOld,
      netNew,
      up: last / startPrice - 1,
      nearHighOk: last >= high * p.nearHigh,
      last,
    };
  };

  /** Entry signal; returns the ranking score (newer-half net inflow), or -1 for no entry. */
  const entryScore = (t: Tape, now: number, rqSol: number): number => {
    if (t.created === null) return -1;
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return -1;
    if (p.skipDevSold && t.devSold) return -1;
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return -1;
    const s = windowStats(t, now);
    if (s === null) return -1;
    const buyersNeeded = p.minBuyers + (t.entries > 0 ? p.reentryExtraBuyers : 0);
    if (s.buys < p.minBuys || s.buyers < buyersNeeded) return -1;
    if (s.buySol - s.sellSol < p.minNetSol) return -1;
    if (p.minBuyShare > 0 && s.buySol < p.minBuyShare * (s.buySol + s.sellSol)) return -1;
    if (s.topBuyerShare > p.maxBuyerShare) return -1;
    if (s.up < p.minPriceUp || s.up > p.maxPriceUp) return -1;
    if (!s.nearHighOk) return -1;
    if (t.createPrice > 0) {
      if (s.last > t.createPrice * (1 + p.maxVsCreate)) return -1;
      if (s.last < t.createPrice * (1 + p.minVsCreate)) return -1;
    }
    if (s.netNew <= 0) return -1;
    if (s.netOld > 0 && s.netNew < p.accel * s.netOld) return -1;
    return s.netNew;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const devSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) continue;
        if (f.status === 'filled') {
          if (f.side === 'buy') boughtCoins.add(f.mint);
          else if (boughtCoins.has(f.mint)) roundTripped.add(f.mint);
        } else if (f.side === 'buy') {
          // A buy that failed or was rejected never spent its SOL: undo the invested
          // bookkeeping and ask for a re-issue while the signal still holds.
          const h = held.get(f.mint);
          if (h !== undefined) {
            h.invested = Math.max(0, h.invested - h.lastBuySol);
            h.lastBuySol = 0;
            h.retryBuy = true;
          }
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
          t.creator = e.creator;
          t.createPrice = Number(e.virtual_sol_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          if (t.creator !== '' && e.user === t.creator && !e.is_buy) {
            t.devSold = true;
            devSell.add(e.mint);
          }
          // Non-finite reserve guard: a zero/garbage reserve print must not
          // poison window stats with NaN/Infinity prices (fresh-window safety).
          const px = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number.isFinite(px) && px > 0 ? px : 0,
          });
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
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
      const sellPending = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
        if (po.order.side === 'sell') sellPending.add(po.order.mint);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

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
      const rqOf = (mint: Pubkey): number => {
        const curve = state.curves.get(mint);
        if (curve === undefined) return 0;
        const mk = marks.get(mint);
        return (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
      };

      // Equity drawdown guard.
      let equity = Number(state.freeCashLamports()) / LAMPORTS;
      for (const mint of state.positions.keys()) equity += Math.max(0, closeValue(mint));
      if (equity > peakEquity) peakEquity = equity;
      if (peakEquity > 0) {
        const dd = 1 - equity / peakEquity;
        if (!halted && dd > p.ddHalt) halted = true;
        else if (halted && dd < p.ddResume) halted = false;
      }

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          const retryAlive = h.retryBuy && !h.filled && now - h.opened <= 300;
          if (!pendingByMint.has(mint) && !retryAlive) {
            held.delete(mint);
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
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        const heldSlots = now - h.opened;
        const riding = rqOf(mint) >= p.rideRqSol;
        let exit = h.exiting;
        if (!exit && devSell.has(mint)) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - (riding ? p.trailRide : p.trail))) exit = true;
        if (!exit && !riding && value >= cost * (1 + p.takeProfit) && netFlow(t, now, p.window) <= 0) exit = true;
        if (!exit && !riding && heldSlots >= p.minHold && netFlow(t, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && !riding && heldSlots > p.stallSlots && value < cost * (1 + p.stallMin)) exit = true;
        if (!exit && !riding && heldSlots > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (exit) {
          h.exiting = true;
          if (sellPending.has(mint)) continue;
          if (orders.length >= cap) break;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        }
      }

      // Probe exits: sell as soon as the probe buy has landed.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);

      const candidates: { mint: Pubkey; score: number }[] = [];
      for (const mint of traded) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (held.has(mint)) {
          candidates.push({ mint, score: Number.MAX_SAFE_INTEGER });
          continue;
        }
        if (halted || slotsLeft <= 0 || mainLeft <= 0) continue;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        const rqNow = Number(curve.real_quote_reserves) / LAMPORTS;
        const score = entryScore(t, now, rqNow);
        if (score >= 0) candidates.push({ mint, score });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));

      for (const { mint } of candidates) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint)!;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (halted || slotsLeft <= 0 || mainLeft <= 0) continue;
          want = Math.min(p.initialSol, p.stakeSol);
        } else {
          if (h.exiting || h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (h.retryBuy) {
            // Re-issue a buy whose fill failed: the entry signal was valid moments
            // ago; only require flow to still be positive.
            if (netFlow(t, now, p.window) <= 0) continue;
            if (rqSol > p.maxRqSol) continue;
            want = Math.min(h.filled ? p.addSol : p.initialSol, p.stakeSol - h.invested);
          } else {
            if (!h.filled) continue;
            if (pos === undefined) continue;
            if (price < h.lastAddPrice * (1 + p.addStep)) continue;
            if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS) * (1 + p.addIfUp)) continue;
            if (netFlow(t, now, p.window) <= 0) continue;
            if (rqSol > p.maxRqSol) continue;
            want = Math.min(p.addSol, p.stakeSol - h.invested);
          }
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastAddPrice: price, lastValue: 0, retryBuy: false, lastBuySol: amount });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
          h.lastBuySol = amount;
          h.retryBuy = false;
        }
      }

      // Guardrail pacing probes.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        if (roundTripped.size < Math.ceil(p.targetCoins * pace)) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (roundTripped.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.add(mint);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
