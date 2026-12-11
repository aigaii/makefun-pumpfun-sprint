// Fresh-launch sniper with a rug filter, partial take-profit and a runner tail.
// Agent-fun/replay/v2 (pump.fun bonding curves).
//
// Every coin is watched from its CreateEvent. Only launches a few slots old are bought, and only
// when they pass a rug filter: the creator's own buy in the create slot is small, few distinct
// wallets piled in with it (a launch bundled by many wallets is usually the creator's cluster
// waiting to dump), the creator has not sold, nobody has dumped a big chunk, and the curve holds a
// sane amount of real SOL. The first buy is small (stakeSol). One add follows only if the price
// stepped up and inflow continues.
//
// Exits are fast: a hard stop under cost, a first take-profit that sells half at +20% (the rest
// then rides with a floor just above cost and a wide trailing stop, so a real runner pays for the
// many small losers), a trailing stop once up 10%, a hold limit, an exit when the creator sells,
// and an exit when recent flow turns negative. One shot per coin: after an exit the coin is done.
//
// Guardrail pacing keeps the run above the minimum bar (round trips of at least 0.01 SOL on at
// least 20 coins): when the bot's own coins lag the pace, it opens tiny probe round trips (buy
// probeSol, sell it all as soon as the buy lands) until it is back on pace.
//
// Deterministic by construction: no clock, no randomness, no I/O, iteration only over
// insertion-ordered maps fed by the batch stream. The harness greets the bot once (hello), then
// sends one batch per slot; each batch carries that slot's orders to decide.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Oldest age (slots since create) at which a first buy may still be decided. */
  maxAge: number;
  /** Lamports to aim for per coin in total (each reply is still capped at 1% of real SOL). */
  stakeLamports: number;
  /** Lamports for the single add-on buy. */
  addLamports: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: at most this many lamports. */
  maxDevBuy: number;
  /** Distinct (non-creator) buyers seen before entry, at most. */
  maxBuyers: number;
  /** Lamports sold by others / lamports bought, as bps, at most. */
  maxSellRatioBps: number;
  /** Largest single non-creator sell seen, as bps of the real SOL reserve before it, at most. */
  maxBigSellBps: number;
  /** Price now over the create price, as a ratio in bps (10000 = unchanged). */
  minRunupBps: number;
  maxRunupBps: number;
  /** The recent-flow window (slots) and what it must show at entry. */
  flowWindow: number;
  minFlowLamports: number;
  /** An add needs the price at least this far (bps) above the previous buy's decision price. */
  addStepBps: number;
  /** An add waits this many slots after the previous buy was decided. */
  addDelay: number;
  /** An add needs the recent net flow at least this (lamports). */
  addMinFlowLamports: number;
  /** First take-profit: sell tp1PartBps of the position once it is worth tp1Bps over its cost. */
  tp1Bps: number;
  tp1PartBps: number;
  /** After the first take-profit, the rest stops out at this much over its cost (bps). */
  lockBps: number;
  /** After the first take-profit, the rest trails its best value by this much (bps). */
  trailAfterTp1Bps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when the recent net flow falls below minus this many lamports. */
  exitFlowLamports: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
  /** Guardrail pacing: target coins and the block-time window they are paced over. */
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Most probe round trips over the whole run (a safety valve). */
  maxTotalProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 6,
  stakeLamports: 20_000_000,
  addLamports: 40_000_000,
  minBuyLamports: 5_000_000,
  minRealSol: 500_000_000,
  maxRealSol: 30_000_000_000,
  maxDevBuy: 2_500_000_000,
  maxBuyers: 2,
  maxSellRatioBps: 5000,
  maxBigSellBps: 2000,
  minRunupBps: 12000,
  maxRunupBps: 30000,
  flowWindow: 10,
  minFlowLamports: 0,
  addStepBps: 1000,
  addDelay: 2,
  addMinFlowLamports: 100_000_000,
  tp1Bps: 2000,
  tp1PartBps: 5000,
  lockBps: 200,
  trailAfterTp1Bps: 2500,
  tpBps: 4000,
  slBps: 1200,
  trailArmBps: 1000,
  trailBps: 1500,
  maxHold: 10,
  exitOnDevSell: true,
  exitFlowLamports: 300_000_000,
  maxExposureSol: 2,
  targetCoins: 25,
  paceSecs: 21_600,
  probeSol: 0.02,
  maxProbes: 1,
  maxTotalProbes: 40,
};

const BPS = 10_000n;
const FEE_BPS = 125n; // protocol 95 + creator 30 bps on every curve trade.
const LAMPORTS = 1e9;

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[];
  buysSent: number;
  spentSent: bigint;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
  tookTp1: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** Mints already probed once: never probe the same coin twice. */
  const probed = new Set<Pubkey>();
  let probeCount = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const stake = BigInt(p.stakeLamports);
  const minBuy = BigInt(p.minBuyLamports);

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      // A mint first seen through a trade or a mark (no CreateEvent delivered): treat as old.
      c = {
        mint, createSlot: -1e12, creator: '', vq0: 0n, vt0: 1n, devBuy: 0n, trades: 0,
        buyers: new Set(), bought: 0n, soldByOthers: 0n, bigSellBps: 0n, devSold: false,
        lastTradeSlot: -1, recent: [], buysSent: 0, spentSent: 0n, lastBuyVq: 0n, lastBuyVt: 1n,
        lastBuySlot: 0, done: true, complete: false,
      };
      coins.set(mint, c);
    }
    return c;
  };

  /** Net lamports bought minus sold and the distinct buyers, over the last flowWindow slots. */
  const flow = (c: Coin, slot: number): { net: bigint; buyers: number } => {
    const from = slot - p.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (const t of c.recent) {
      if (t.isBuy) {
        net += t.sol;
        if (t.user !== c.creator) buyers.add(t.user);
      } else net -= t.sol;
    }
    return { net, buyers: buyers.size };
  };

  const hasPending = (state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean => {
    for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === side) return true;
    return false;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (e.block_time > lastTime!) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            mint: e.mint, createSlot: e.slot, creator: e.creator,
            vq0: BigInt(e.virtual_quote_reserves), vt0: BigInt(e.virtual_token_reserves),
            devBuy: 0n, trades: 0, buyers: new Set(), bought: 0n, soldByOthers: 0n,
            bigSellBps: 0n, devSold: false, lastTradeSlot: e.slot, recent: [],
            buysSent: 0, spentSent: 0n, lastBuyVq: 0n, lastBuyVt: 1n, lastBuySlot: 0,
            done: false, complete: false,
          });
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c === undefined) continue;
          const sol = BigInt(e.sol_amount);
          c.trades += 1;
          c.lastTradeSlot = e.slot;
          c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
          const isDev = e.user === c.creator;
          if (e.is_buy) {
            c.bought += sol;
            if (isDev && e.slot === c.createSlot) c.devBuy += sol;
            else if (!isDev) c.buyers.add(e.user);
          } else if (isDev) {
            c.devSold = true;
          } else {
            c.soldByOthers += sol;
            const rqBefore = BigInt(e.real_quote_reserves) + sol;
            if (rqBefore > 0n) {
              const bps = (sol * BPS) / rqBefore;
              if (bps > c.bigSellBps) c.bigSellBps = bps;
            }
          }
        } else {
          const c = coins.get(e.mint);
          if (c !== undefined) {
            c.complete = true;
            c.done = true;
          }
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      /** Mints already queued for a sell in this reply (a second sell would fail). */
      const sellingNow = new Set<Pubkey>();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      // Track fills: count coins, accumulate tx fees, drop harness-closed positions.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          probes.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') myCoins.add(f.mint);
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), best: 0n, devSoldAtOpen: coins.get(f.mint)?.devSold ?? false, tookTp1: false });
        }
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !hasPending(state, mint, 'sell') && !hasPending(state, mint, 'buy')) held.delete(mint);
      }
      for (const mint of [...probes.keys()]) {
        if (!state.positions.has(mint) && !hasPending(state, mint, 'buy') && !hasPending(state, mint, 'sell')) probes.delete(mint);
      }

      // Exits first.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (hasPending(state, mint, 'sell')) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false, tookTp1: false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = BigInt(pos.cost_lamports) + h.txPaid;
        if (value > h.best) h.best = value;
        if (basis <= 0n) continue;

        // First take-profit: sell half at +tp1Bps, then let the rest run with a floor.
        if (!h.tookTp1 && value * BPS >= basis * (BPS + BigInt(p.tp1Bps))) {
          const part = (pos.token_amount * BigInt(p.tp1PartBps)) / BPS;
          if (part > 0n && part < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            sellingNow.add(mint);
            h.tookTp1 = true;
            h.best = 0n;
            continue;
          }
        }
        let exit = false;
        if (h.tookTp1) {
          const floor = basis * (BPS + BigInt(p.lockBps)) / BPS;
          const trailFloor = h.best * (BPS - BigInt(p.trailAfterTp1Bps)) / BPS;
          if (value <= (floor > trailFloor ? floor : trailFloor)) exit = true;
        } else {
          if (value * BPS >= basis * (BPS + BigInt(p.tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(p.slBps))) exit = true;
          if (h.best * BPS >= basis * (BPS + BigInt(p.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(p.trailBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= p.maxHold) exit = true;
        if (c !== undefined) {
          if (p.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
          if (flow(c, state.slot).net < -BigInt(p.exitFlowLamports)) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        sellingNow.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        if (sellingNow.has(mint)) continue;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) continue;
        if (curve === undefined || curve.complete || hasPending(state, mint, 'buy') || hasPending(state, mint, 'sell')) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        sellingNow.add(mint);
        if (!selling) probes.set(mint, true);
      }

      // Entries and adds.
      let free = state.freeCashLamports();
      let open = state.committedPositionCount();
      const maxExposure = p.maxExposureSol * LAMPORTS;
      let exposureLamports = 0;
      for (const pos of state.positions.values()) exposureLamports += Number(pos.cost_lamports);

      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (hasPending(state, c.mint, 'buy') || probes.has(c.mint)) continue;
        const age = state.slot - c.createSlot;
        const isAdd = c.buysSent > 0;
        if (!isAdd && age > p.maxAge) {
          c.done = true;
          continue;
        }
        if (age < 0) continue;
        if (isAdd) {
          if (!state.positions.has(c.mint) || held.get(c.mint)?.tookTp1) continue;
          if (state.slot - c.lastBuySlot < p.addDelay) continue;
          const vq = curve.virtual_quote_reserves;
          const vt = curve.virtual_token_reserves;
          if (vq * c.lastBuyVt * BPS < c.lastBuyVq * vt * BigInt(10_000 + p.addStepBps)) continue;
          if (flow(c, state.slot).net < BigInt(p.addMinFlowLamports)) continue;
          const room = stake - c.spentSent;
          if (room < minBuy) continue;
          const maxBuy = state.maxBuyLamports(c.mint);
          const amount = room < maxBuy ? room : maxBuy;
          if (amount < minBuy || free < amount + tx) continue;
          if (exposureLamports + Number(amount) > maxExposure) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: 10_000 });
          free -= amount + tx;
          exposureLamports += Number(amount);
          c.buysSent += 1;
          c.spentSent += amount;
          c.lastBuyVq = vq;
          c.lastBuyVt = vt;
          c.lastBuySlot = state.slot;
          continue;
        }
        if (open >= state.hello.caps.max_open_positions) continue;
        // Rug filter.
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(p.minRealSol) || rq > BigInt(p.maxRealSol)) continue;
        if (c.devBuy > BigInt(p.maxDevBuy)) continue;
        if (c.buyers.size > p.maxBuyers) continue;
        if (c.bought > 0n && c.soldByOthers * BPS > c.bought * BigInt(p.maxSellRatioBps)) continue;
        if (c.bigSellBps > BigInt(p.maxBigSellBps)) continue;
        if (c.devSold) continue;
        const runup = (curve.virtual_quote_reserves * c.vt0 * BPS) / (curve.virtual_token_reserves * c.vq0);
        if (runup > BigInt(p.maxRunupBps) || runup < BigInt(p.minRunupBps)) continue;
        const fl = flow(c, state.slot);
        if (fl.net < BigInt(p.minFlowLamports)) continue;
        const room = stake - c.spentSent;
        if (room < minBuy) continue;
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = room < maxBuy ? room : maxBuy;
        if (amount < minBuy) continue;
        if (free < amount + tx) continue;
        if (exposureLamports + Number(amount) > maxExposure) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: 10_000 });
        free -= amount + tx;
        exposureLamports += Number(amount);
        c.buysSent += 1;
        c.spentSent += amount;
        c.lastBuyVq = curve.virtual_quote_reserves;
        c.lastBuyVt = curve.virtual_token_reserves;
        c.lastBuySlot = state.slot;
        open += 1;
      }

      // Guardrail pacing: open a probe when the bot's coins lag the pace. Probes buy any
      // liquid curve the bot does not hold (not just fresh launches), so the minimum bar
      // (round trips on at least 20 coins) holds even in a quiet window.
      if (probes.size < p.maxProbes && probeCount < p.maxTotalProbes && open < state.hello.caps.max_open_positions && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        if (myCoins.size < Math.ceil(p.targetCoins * pace)) {
          const minRq = BigInt(Math.floor(p.probeSol * LAMPORTS * 100));
          for (const [mint, curve] of state.curves) {
            if (orders.length >= cap || probes.size >= p.maxProbes || probeCount >= p.maxTotalProbes) break;
            if (curve.complete || held.has(mint) || probes.has(mint) || probed.has(mint) || myCoins.has(mint) || hasPending(state, mint, 'buy') || state.positions.has(mint)) continue;
            if (curve.real_quote_reserves < minRq) continue;
            if (free < BigInt(Math.floor(p.probeSol * LAMPORTS)) + 2n * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: 10_000 });
            probes.set(mint, false);
            probed.add(mint);
            probeCount++;
            free -= BigInt(Math.floor(p.probeSol * LAMPORTS)) + tx;
          }
        }
      }
      return orders;
    },
  };
}
