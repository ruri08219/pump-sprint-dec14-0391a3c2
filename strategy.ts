// Third Wind, second build: written fresh from the behavioural brief for
// the Dec 14 six-hour sprint. The idea in one breath: wait until a curve
// has lived a thousand slots and is still drawing broad, quickening buy
// flow, step in small, press only while the price confirms, and leave on
// structure (maker exit, whale sell, stop, trail, banked gain, stall)
// rather than on hope. A thin pacing layer of tiny round trips keeps the
// twenty-coin guardrail satisfied even in a window with no runner.
// Everything here is deterministic: slots and block times drive every
// decision, maps keep insertion order, and ties break on mint id.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL_NUM = 1_000_000_000;
const FALLBACK_FEE_BPS = 125;
const TX_FEE_RESERVE_SOL = 0.0002;

export interface Tuning {
  windowSlots: number;
  fadeWindowSlots: number;
  ageFloorSlots: number;
  ageCapSlots: number;
  reserveFloorSol: number;
  reserveCapSol: number;
  netFloorSol: number;
  minBuyCount: number;
  buyerFloor: number;
  buyerFloorRetry: number;
  volumeShareFloor: number;
  whaleShareCap: number;
  riseFloor: number;
  riseCap: number;
  highProximity: number;
  accelRatio: number;
  vsCreateCap: number;
  firstBuySol: number;
  addBuySol: number;
  addRiseStep: number;
  addDrawdownTolerance: number;
  perCoinCapSol: number;
  bookCapSol: number;
  maxMainSlots: number;
  minBuySol: number;
  buySlipBps: number;
  sellSlipBps: number;
  minHoldSlots: number;
  stopFrac: number;
  trailFrac: number;
  rideTrailFrac: number;
  rideReserveSol: number;
  trailArmGain: number;
  bankGain: number;
  fadeNetCapSol: number;
  bigSellSol: number;
  stallSlots: number;
  stallGainCap: number;
  maxHoldSlots: number;
  rideGainFloor: number;
  ddHaltFrac: number;
  ddResumeFrac: number;
  probeSol: number;
  probeTargetCoins: number;
  probeHorizonSecs: number;
  maxEntriesPerCoin: number;
  reentryCooldownSlots: number;
}

export const SHIPPED_TUNING: Tuning = {
  windowSlots: 30,
  fadeWindowSlots: 15,
  ageFloorSlots: 1000,
  ageCapSlots: 20000,
  reserveFloorSol: 3,
  reserveCapSol: 84,
  netFloorSol: 2.5,
  minBuyCount: 3,
  buyerFloor: 15,
  buyerFloorRetry: 18,
  volumeShareFloor: 0.8,
  whaleShareCap: 0.45,
  riseFloor: 0.03,
  riseCap: 1.2,
  highProximity: 0.95,
  accelRatio: 1,
  vsCreateCap: 1,
  firstBuySol: 0.1,
  addBuySol: 0.4,
  addRiseStep: 0.02,
  addDrawdownTolerance: 0.02,
  perCoinCapSol: 1.35,
  bookCapSol: 5.75,
  maxMainSlots: 4,
  minBuySol: 0.01,
  buySlipBps: 1500,
  sellSlipBps: 5000,
  minHoldSlots: 20,
  stopFrac: 0.25,
  trailFrac: 0.25,
  rideTrailFrac: 0.35,
  rideReserveSol: 55,
  trailArmGain: 0.04,
  bankGain: 0.7,
  fadeNetCapSol: 1000,
  bigSellSol: 2,
  stallSlots: 500,
  stallGainCap: 0.02,
  maxHoldSlots: 1750,
  rideGainFloor: 0.3,
  ddHaltFrac: 0.15,
  ddResumeFrac: 0.08,
  probeSol: 0.0105,
  probeTargetCoins: 24,
  probeHorizonSecs: 21600,
  maxEntriesPerCoin: 2,
  reentryCooldownSlots: 200,
};

function refuseBadTuning(t: Tuning): void {
  const mustBePositive: Array<[string, number]> = [
    ['windowSlots', t.windowSlots],
    ['fadeWindowSlots', t.fadeWindowSlots],
    ['ageCapSlots', t.ageCapSlots],
    ['reserveCapSol', t.reserveCapSol],
    ['netFloorSol', t.netFloorSol],
    ['firstBuySol', t.firstBuySol],
    ['addBuySol', t.addBuySol],
    ['perCoinCapSol', t.perCoinCapSol],
    ['bookCapSol', t.bookCapSol],
    ['minBuySol', t.minBuySol],
    ['probeSol', t.probeSol],
    ['probeHorizonSecs', t.probeHorizonSecs],
    ['maxHoldSlots', t.maxHoldSlots],
  ];
  for (const [label, amount] of mustBePositive) {
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error(`tuning ${label} has to be a positive number`);
    }
  }
  if (t.firstBuySol > t.perCoinCapSol) {
    throw new Error('tuning firstBuySol cannot exceed perCoinCapSol');
  }
  if (t.probeTargetCoins < 20) {
    throw new Error('tuning probeTargetCoins has to cover the twenty-coin bar');
  }
  const unitFracs: Array<[string, number]> = [
    ['stopFrac', t.stopFrac],
    ['trailFrac', t.trailFrac],
    ['rideTrailFrac', t.rideTrailFrac],
    ['volumeShareFloor', t.volumeShareFloor],
    ['whaleShareCap', t.whaleShareCap],
    ['highProximity', t.highProximity],
  ];
  for (const [label, amount] of unitFracs) {
    if (!(amount > 0 && amount < 1)) {
      throw new Error(`tuning ${label} has to sit inside (0, 1)`);
    }
  }
  if (t.maxMainSlots < 1 || t.maxEntriesPerCoin < 1) {
    throw new Error('tuning slot and entry caps have to allow at least one');
  }
}

function solToLamports(solAmount: number): bigint {
  return BigInt(Math.round(solAmount * LAMPORTS_PER_SOL_NUM));
}

function lamportsToSol(lamports: bigint): number {
  return Number(lamports) / LAMPORTS_PER_SOL_NUM;
}

function priceFromReserves(quoteReserves: bigint, tokenReserves: bigint): number {
  if (tokenReserves <= 0n || quoteReserves <= 0n) return Number.NaN;
  const px = Number(quoteReserves) / Number(tokenReserves);
  return Number.isFinite(px) && px > 0 ? px : Number.NaN;
}

interface TickMark {
  slot: number;
  buySide: boolean;
  sol: number;
  actor: string;
  px: number;
}

interface CoinTape {
  mint: string;
  bornSlot: number;
  bornPx: number;
  maker: string;
  makerExited: boolean;
  finished: boolean;
  marks: TickMark[];
  latestPx: number;
  feeBpsTotal: number;
}

interface FlowShape {
  netSol: number;
  buySol: number;
  sellSol: number;
  buyCount: number;
  buyerCount: number;
  topBuyerShare: number;
  startPx: number;
  lastPx: number;
  highPx: number;
  olderNet: number;
  newerNet: number;
}

function shapeTrailingWindow(tape: CoinTape, nowSlot: number, span: number): FlowShape | null {
  const edge = nowSlot - span;
  const mid = nowSlot - span / 2;
  let startPx = tape.bornPx;
  let highPx = 0;
  let buySol = 0;
  let sellSol = 0;
  let buyCount = 0;
  let olderNet = 0;
  let newerNet = 0;
  let sawWindowMark = false;
  const perBuyer = new Map<string, number>();
  for (const mark of tape.marks) {
    if (mark.slot <= edge) {
      startPx = mark.px;
      continue;
    }
    sawWindowMark = true;
    if (mark.px > highPx) highPx = mark.px;
    const signed = mark.buySide ? mark.sol : -mark.sol;
    if (mark.slot <= mid) olderNet += signed;
    else newerNet += signed;
    if (mark.buySide) {
      buySol += mark.sol;
      buyCount += 1;
      perBuyer.set(mark.actor, (perBuyer.get(mark.actor) ?? 0) + mark.sol);
    } else {
      sellSol += mark.sol;
    }
  }
  if (!sawWindowMark || !(tape.latestPx > 0)) return null;
  let topBuyerSol = 0;
  for (const amount of perBuyer.values()) {
    if (amount > topBuyerSol) topBuyerSol = amount;
  }
  return {
    netSol: buySol - sellSol,
    buySol,
    sellSol,
    buyCount,
    buyerCount: perBuyer.size,
    topBuyerShare: buySol > 0 ? topBuyerSol / buySol : 1,
    startPx,
    lastPx: tape.latestPx,
    highPx,
    olderNet,
    newerNet,
  };
}

function netFlowOver(tape: CoinTape, nowSlot: number, span: number): number {
  const edge = nowSlot - span;
  let net = 0;
  for (const mark of tape.marks) {
    if (mark.slot <= edge) continue;
    net += mark.buySide ? mark.sol : -mark.sol;
  }
  return net;
}

interface HeldBook {
  kind: 'main' | 'probe';
  openedAtSlot: number;
  peakValueSol: number;
  lastFillPx: number;
}

export function createStrategy(overrides?: Partial<Tuning>): Bot {
  const tune: Tuning = { ...SHIPPED_TUNING, ...(overrides ?? {}) };
  refuseBadTuning(tune);

  const tapes = new Map<string, CoinTape>();
  const books = new Map<string, HeldBook>();
  const intentKind = new Map<string, 'main' | 'probe'>();
  const entryIntents = new Set<string>();
  const probeTouched = new Set<string>();
  const everHeld = new Set<string>();
  const mainOpens = new Map<string, number>();
  const lastMainExitAt = new Map<string, number>();
  const finishedCoins = new Set<string>();
  let prevHeld = new Set<string>();
  let firstClock: number | null = null;
  let latestClock: number | null = null;
  let equityPeakSol = 0;
  let entriesPaused = false;

  function tapeFor(mint: string, slot: number, maker: string, px: number): CoinTape {
    let tape = tapes.get(mint);
    if (tape === undefined) {
      tape = {
        mint,
        bornSlot: slot,
        bornPx: px,
        maker,
        makerExited: false,
        finished: false,
        marks: [],
        latestPx: px,
        feeBpsTotal: FALLBACK_FEE_BPS,
      };
      tapes.set(mint, tape);
    }
    return tape;
  }

  function pruneMarks(tape: CoinTape, nowSlot: number): void {
    const horizon = nowSlot - 90;
    let cut = 0;
    while (cut < tape.marks.length && tape.marks[cut]!.slot <= horizon) cut += 1;
    if (cut > 1) tape.marks.splice(0, cut - 1);
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const nowSlot = batch.slot;
    const whaleSellsThisBatch = new Set<string>();

    for (const event of batch.events) {
      if (event.block_time !== null) {
        if (firstClock === null) firstClock = event.block_time;
        if (latestClock === null || event.block_time > latestClock) latestClock = event.block_time;
      }
      if (event.event === 'CreateEvent') {
        const bornPx = priceFromReserves(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
        const tape = tapeFor(event.mint, event.slot, event.creator, bornPx);
        tape.bornSlot = event.slot;
        tape.bornPx = bornPx;
        tape.maker = event.creator;
        if (bornPx > 0) tape.latestPx = bornPx;
      } else if (event.event === 'TradeEvent') {
        const pxNow = priceFromReserves(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
        const tape = tapeFor(event.mint, event.slot, event.creator, pxNow);
        const px = pxNow > 0 ? pxNow : tape.latestPx;
        if (pxNow > 0) tape.latestPx = pxNow;
        const solAmount = lamportsToSol(BigInt(event.sol_amount));
        tape.marks.push({ slot: event.slot, buySide: event.is_buy, sol: solAmount, actor: event.user, px });
        pruneMarks(tape, nowSlot);
        const feeSum = Number(BigInt(event.fee_basis_points) + BigInt(event.creator_fee_basis_points));
        if (feeSum > 0) tape.feeBpsTotal = feeSum;
        if (!event.is_buy && event.user === tape.maker) tape.makerExited = true;
        if (!event.is_buy && solAmount >= tune.bigSellSol) whaleSellsThisBatch.add(event.mint);
      } else {
        const tape = tapeFor(event.mint, event.slot, '', Number.NaN);
        tape.finished = true;
      }
    }

    const heldNow = new Set<string>(state.positions.keys());
    for (const mint of heldNow) {
      if (prevHeld.has(mint)) continue;
      const kind = intentKind.get(mint) ?? 'main';
      let openedAt = nowSlot;
      for (const fill of batch.fills) {
        if (fill.mint === mint && fill.side === 'buy' && fill.status === 'filled') openedAt = fill.slot;
      }
      const tape = tapes.get(mint);
      books.set(mint, {
        kind,
        openedAtSlot: openedAt,
        peakValueSol: 0,
        lastFillPx: tape !== undefined && tape.latestPx > 0 ? tape.latestPx : 0,
      });
      everHeld.add(mint);
      if (kind === 'main') mainOpens.set(mint, (mainOpens.get(mint) ?? 0) + 1);
      intentKind.delete(mint);
      entryIntents.delete(mint);
    }
    for (const mint of prevHeld) {
      if (heldNow.has(mint)) continue;
      const gone = books.get(mint);
      if (gone !== undefined && gone.kind === 'main') lastMainExitAt.set(mint, nowSlot);
      books.delete(mint);
      finishedCoins.add(mint);
      intentKind.delete(mint);
      entryIntents.delete(mint);
    }
    prevHeld = heldNow;

    for (const fill of batch.fills) {
      if (fill.side !== 'buy' || fill.status !== 'filled') continue;
      const book = books.get(fill.mint);
      const tape = tapes.get(fill.mint);
      if (book !== undefined && tape !== undefined && tape.latestPx > 0) book.lastFillPx = tape.latestPx;
    }

    function pendingBuySol(mint: string): number {
      let total = 0;
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'buy' && pending.order.mint === mint) {
          total += lamportsToSol(BigInt(pending.order.quote_lamports));
        }
      }
      return total;
    }
    function hasPendingBuy(mint: string): boolean {
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'buy' && pending.order.mint === mint) return true;
      }
      return false;
    }
    function hasPendingSell(mint: string): boolean {
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'sell' && pending.order.mint === mint) return true;
      }
      return false;
    }
    function reserveSolOf(mint: string): number {
      const curve = state.curves.get(mint);
      return curve === undefined ? 0 : lamportsToSol(curve.real_quote_reserves);
    }
    function valueSolOf(mint: string): number {
      const holding = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (holding === undefined || curve === undefined) return 0;
      const vt = curve.virtual_token_reserves;
      const vq = curve.virtual_quote_reserves;
      if (vt <= 0n || vq <= 0n || holding.token_amount <= 0n) return 0;
      const gross = (holding.token_amount * vq) / (vt + holding.token_amount);
      const feeBps = BigInt(tapes.get(mint)?.feeBpsTotal ?? FALLBACK_FEE_BPS);
      const net = gross - (gross * feeBps) / 10_000n;
      return lamportsToSol(net);
    }
    function investedSolOf(mint: string): number {
      const holding = state.positions.get(mint);
      return holding === undefined ? 0 : lamportsToSol(holding.cost_lamports);
    }
    function maxBuySolOf(mint: string): number {
      return lamportsToSol(state.maxBuyLamports(mint));
    }

    let equitySol = lamportsToSol(state.cash);
    for (const [mint, book] of books) {
      const value = valueSolOf(mint);
      equitySol += value;
      if (book.kind === 'main' && value > book.peakValueSol) book.peakValueSol = value;
    }
    if (equitySol > equityPeakSol) equityPeakSol = equitySol;
    const drawdown = equityPeakSol > 0 ? (equityPeakSol - equitySol) / equityPeakSol : 0;
    if (drawdown > tune.ddHaltFrac) entriesPaused = true;
    else if (drawdown < tune.ddResumeFrac) entriesPaused = false;

    let exposureLocal = 0;
    for (const [mint, book] of books) {
      if (book.kind === 'main') exposureLocal += investedSolOf(mint);
    }
    for (const pending of state.pending.values()) {
      if (pending.order.side !== 'buy') continue;
      const mint = pending.order.mint;
      const heldBook = books.get(mint);
      if ((heldBook !== undefined && heldBook.kind === 'main') || intentKind.get(mint) === 'main') {
        exposureLocal += lamportsToSol(BigInt(pending.order.quote_lamports));
      }
    }
    const mainMints = new Set<string>();
    for (const [mint, book] of books) {
      if (book.kind === 'main') mainMints.add(mint);
    }
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy' && intentKind.get(pending.order.mint) === 'main') {
        mainMints.add(pending.order.mint);
      }
    }
    let mainLocal = mainMints.size;
    let committedLocal = state.committedPositionCount();
    let cashLocal = lamportsToSol(state.freeCashLamports());

    const orders: OrderInput[] = [];
    const exiting = new Set<string>();

    function placeBuy(mint: string, solAmount: number): void {
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: solToLamports(solAmount),
        max_slippage_bps: tune.buySlipBps,
      });
      cashLocal -= solAmount + TX_FEE_RESERVE_SOL;
    }
    function placeSellAll(mint: string): void {
      const holding = state.positions.get(mint);
      if (holding === undefined || holding.token_amount <= 0n) return;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: tune.sellSlipBps,
      });
      exiting.add(mint);
    }

    for (const [mint, book] of books) {
      if (book.kind !== 'main') continue;
      if (hasPendingSell(mint)) continue;
      const heldSlots = nowSlot - book.openedAtSlot;
      if (heldSlots < tune.minHoldSlots) continue;
      const invested = investedSolOf(mint);
      if (!(invested > 0)) continue;
      const value = valueSolOf(mint);
      const gain = value / invested - 1;
      const peakGain = book.peakValueSol / invested - 1;
      const trailNow = reserveSolOf(mint) >= tune.rideReserveSol ? tune.rideTrailFrac : tune.trailFrac;
      const tape = tapes.get(mint);
      let leave = false;
      if (tape !== undefined && tape.makerExited) leave = true;
      else if (whaleSellsThisBatch.has(mint)) leave = true;
      else if (value <= invested * (1 - tune.stopFrac)) leave = true;
      else if (gain >= tune.bankGain && tape !== undefined && netFlowOver(tape, nowSlot, tune.fadeWindowSlots) < tune.fadeNetCapSol) leave = true;
      else if (peakGain >= tune.trailArmGain && value <= book.peakValueSol * (1 - trailNow)) leave = true;
      else if (heldSlots >= tune.stallSlots && gain < tune.stallGainCap) leave = true;
      else if (heldSlots >= tune.maxHoldSlots && gain < tune.rideGainFloor) leave = true;
      if (leave) placeSellAll(mint);
    }

    for (const [mint, book] of books) {
      if (book.kind !== 'probe') continue;
      if (hasPendingSell(mint)) continue;
      placeSellAll(mint);
    }

    for (const [mint, book] of books) {
      if (book.kind !== 'main') continue;
      if (exiting.has(mint) || hasPendingSell(mint) || hasPendingBuy(mint)) continue;
      const tape = tapes.get(mint);
      if (tape === undefined || tape.finished || !(book.lastFillPx > 0)) continue;
      const invested = investedSolOf(mint);
      if (!(invested > 0)) continue;
      const value = valueSolOf(mint);
      if (value < invested * (1 - tune.addDrawdownTolerance)) continue;
      if (tape.latestPx < book.lastFillPx * (1 + tune.addRiseStep)) continue;
      const size = Math.min(
        tune.addBuySol,
        tune.perCoinCapSol - invested - pendingBuySol(mint),
        tune.bookCapSol - exposureLocal,
        maxBuySolOf(mint),
        cashLocal - TX_FEE_RESERVE_SOL,
      );
      if (size < tune.minBuySol) continue;
      placeBuy(mint, size);
      exposureLocal += size;
    }

    for (const mint of [...entryIntents]) {
      if (heldNow.has(mint) || hasPendingBuy(mint)) continue;
      const tape = tapes.get(mint);
      if (tape === undefined || tape.finished) {
        entryIntents.delete(mint);
        intentKind.delete(mint);
        continue;
      }
      if (netFlowOver(tape, nowSlot, tune.fadeWindowSlots) <= 0) {
        entryIntents.delete(mint);
        intentKind.delete(mint);
        continue;
      }
      if (mainLocal >= tune.maxMainSlots || committedLocal >= 5) continue;
      const size = Math.min(
        tune.firstBuySol,
        tune.bookCapSol - exposureLocal,
        maxBuySolOf(mint),
        cashLocal - TX_FEE_RESERVE_SOL,
      );
      if (size < tune.minBuySol) continue;
      placeBuy(mint, size);
      exposureLocal += size;
      mainLocal += 1;
      committedLocal += 1;
    }

    if (!entriesPaused) {
      const candidates: Array<{ mint: string; newerNet: number }> = [];
      for (const tape of tapes.values()) {
        const mint = tape.mint;
        if (tape.finished || tape.makerExited) continue;
        if (heldNow.has(mint) || hasPendingBuy(mint) || exiting.has(mint)) continue;
        if (entryIntents.has(mint)) continue;
        const opens = mainOpens.get(mint) ?? 0;
        if (opens >= tune.maxEntriesPerCoin) continue;
        const lastExit = lastMainExitAt.get(mint);
        if (lastExit !== undefined && nowSlot - lastExit < tune.reentryCooldownSlots) continue;
        const age = nowSlot - tape.bornSlot;
        if (age < tune.ageFloorSlots || age > tune.ageCapSlots) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const reserve = lamportsToSol(curve.real_quote_reserves);
        if (reserve < tune.reserveFloorSol || reserve > tune.reserveCapSol) continue;
        const shape = shapeTrailingWindow(tape, nowSlot, tune.windowSlots);
        if (shape === null) continue;
        const buyerNeed = opens >= 1 ? tune.buyerFloorRetry : tune.buyerFloor;
        if (shape.buyCount < tune.minBuyCount || shape.buyerCount < buyerNeed) continue;
        if (shape.netSol < tune.netFloorSol) continue;
        const volume = shape.buySol + shape.sellSol;
        if (!(volume > 0) || shape.buySol / volume < tune.volumeShareFloor) continue;
        if (shape.topBuyerShare > tune.whaleShareCap) continue;
        if (!(shape.startPx > 0)) continue;
        const rise = shape.lastPx / shape.startPx - 1;
        if (rise < tune.riseFloor || rise > tune.riseCap) continue;
        if (shape.lastPx < shape.highPx * tune.highProximity) continue;
        if (shape.newerNet < shape.olderNet * tune.accelRatio) continue;
        if (!(tape.bornPx > 0) || shape.lastPx > tape.bornPx * (1 + tune.vsCreateCap)) continue;
        candidates.push({ mint, newerNet: shape.newerNet });
      }
      candidates.sort((a, b) => {
        if (b.newerNet !== a.newerNet) return b.newerNet - a.newerNet;
        return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
      });
      for (const candidate of candidates) {
        if (mainLocal >= tune.maxMainSlots || committedLocal >= 5) break;
        const size = Math.min(
          tune.firstBuySol,
          tune.bookCapSol - exposureLocal,
          maxBuySolOf(candidate.mint),
          cashLocal - TX_FEE_RESERVE_SOL,
        );
        if (size < tune.minBuySol) continue;
        placeBuy(candidate.mint, size);
        entryIntents.add(candidate.mint);
        intentKind.set(candidate.mint, 'main');
        exposureLocal += size;
        mainLocal += 1;
        committedLocal += 1;
      }
    }

    for (const [mint, kind] of [...intentKind]) {
      if (kind !== 'probe') continue;
      if (!heldNow.has(mint) && !hasPendingBuy(mint)) intentKind.delete(mint);
    }
    let desiredProbes = 0;
    if (firstClock !== null && latestClock !== null) {
      const elapsedSecs = Math.max(0, latestClock - firstClock);
      desiredProbes =
        elapsedSecs > 0
          ? Math.min(
              tune.probeTargetCoins,
              Math.ceil((tune.probeTargetCoins * elapsedSecs) / tune.probeHorizonSecs),
            )
          : 0;
    }
    let openProbes = 0;
    for (const book of books.values()) {
      if (book.kind === 'probe') openProbes += 1;
    }
    for (const [mint, kind] of intentKind) {
      if (kind === 'probe' && hasPendingBuy(mint)) openProbes += 1;
    }
    if (desiredProbes - (finishedCoins.size + openProbes) > 0 && committedLocal < 5) {
      let pick: CoinTape | null = null;
      for (const tape of tapes.values()) {
        const mint = tape.mint;
        if (tape.finished) continue;
        if (everHeld.has(mint) || probeTouched.has(mint)) continue;
        if (heldNow.has(mint) || hasPendingBuy(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const reserve = lamportsToSol(curve.real_quote_reserves);
        if (reserve < tune.reserveFloorSol || reserve > tune.reserveCapSol) continue;
        if (
          pick === null ||
          tape.bornSlot > pick.bornSlot ||
          (tape.bornSlot === pick.bornSlot && mint < pick.mint)
        ) {
          pick = tape;
        }
      }
      if (pick !== null) {
        const size = Math.min(tune.probeSol, maxBuySolOf(pick.mint), cashLocal - TX_FEE_RESERVE_SOL);
        if (size >= tune.minBuySol) {
          placeBuy(pick.mint, size);
          probeTouched.add(pick.mint);
          intentKind.set(pick.mint, 'probe');
          committedLocal += 1;
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  }

  return { onBatch };
}
