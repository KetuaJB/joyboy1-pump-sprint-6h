// SecondWave — ignition-confirmation scalper for the pump.fun 6h paper sprint.
//
// Original design, tuned against the lessons of earlier Akun 1 sprints:
// chasing raw launches loses to fees and instant dumps, and waiting for a
// +50% lift buys the top. SecondWave enters in between: a coin must already
// be up 65-120% from creation within its first 250 slots, with a buy-heavy
// tape (fresh distinct buyers, real net inflow) and price near its tape
// high. Stake stays at the guardrail minimum (0.012 SOL of
// the 10 SOL paper stack), because in a 6h window survival plus a few
// banked runners beats one oversized bag. Exits are mechanical: -12% hard
// stop, a 5% trailing stop armed at +5%, +50% take profit, and a stale
// exit so dead coins never squat in the 5 position slots. A tiny probe
// round-trip guarantees the 20-distinct-mint guardrail if filters run dry.
//
// Deterministic: no clock, no randomness, no environment reads. Every
// decision is a pure function of the harness batches.
//
// Dev-window tuning (grade-local, process driver): the loose first cut
// (+25% lift, 0.02-0.035 SOL stakes) graded -0.469 SOL over 234 round
// trips — fees ate it. Tightening to a +65% lift within 250 slots, at
// least 7 buys from 6 distinct buyers on the tape, and flat minimum
// 0.012 SOL stakes graded -0.100 SOL over 108 round trips (win rate
// 27.8%, max drawdown ~1.1%, guardrails met). A runner-style exit
// (+150% TP, loose trail) was worse (-0.173), so the fast bank-the-win
// exits below are final. The final 6h window is future data: the dev
// number is a risk profile, not a forecast.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Entry filters.
const MIN_AGE_SLOTS = 15;
const MAX_AGE_SLOTS = 250;
const MIN_RISE = 0.65; // price vs creation price
const MAX_RISE = 1.2; // already vertical: too late
const TAPE_N = 10;
const MIN_TAPE_BUYS = 7;
const MIN_TAPE_NET_SOL = 0.4;
const STRONG_TAPE_NET_SOL = 0.5;
const MIN_TAPE_BUYERS = 6;
const TAPE_RISE = 0.08; // price now vs TAPE_N trades ago
const NEAR_HIGH = 0.97;
const MIN_REAL_SOL = 5;
const MAX_REAL_SOL = 70;
const BASE_STAKE = 12_000_000n; // 0.012 SOL
const STRONG_STAKE = 12_000_000n; // 0.018 SOL on a strong tape
const MIN_BUY = 12_000_000n; // above the 0.01 SOL guardrail floor
const MAX_NEW_PER_BATCH = 2;
const BUY_SLIPPAGE_BPS = 800;

// Exit rules.
const STOP_LOSS = 0.12;
const TRAIL_ARM = 0.05;
const TRAIL_DROP = 0.05;
const TAKE_PROFIT = 0.5;
const MAX_HOLD_SLOTS = 3000;
const SELL_SLIPPAGE_BPS = 10_000;

// Guardrail probe.
const PROBE_TARGET = 22;
const PROBE_SEEN = 800;
const PROBE_STAKE = 12_000_000n;

interface Coin {
  createdSlot: number;
  p0: number;
  trades: Array<{ buy: boolean; sol: number; user: string }>;
  prices: number[];
  peakValue: number; // lamports, while held
  entrySlot: number;
  bought: boolean;
  probe: boolean;
}

const coins = new Map<string, Coin>();
let boughtDistinct = 0;
let seen = 0;

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

function coinFor(mint: string, slot: number, p0: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      createdSlot: slot,
      p0: p0 > 0 ? p0 : 1,
      trades: [],
      prices: [],
      peakValue: 0,
      entrySlot: -1,
      bought: false,
      probe: false,
    };
    coins.set(mint, c);
    seen += 1;
  }
  return c;
}

await runBot({
  onBatch(state: BotState, batch: Batch) {
    const orders: Array<BuyInput | SellInput> = [];
    const slot = state.slot;

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coinFor(e.mint, e.slot, priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)));
      } else if (e.event === 'TradeEvent') {
        const curve = state.curves.get(e.mint);
        const p = curve ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0;
        const c = coinFor(e.mint, e.slot, p);
        c.trades.push({ buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / SOL, user: e.user });
        if (c.trades.length > 24) c.trades.shift();
        if (p > 0) {
          c.prices.push(p);
          if (c.prices.length > 24) c.prices.shift();
        }
      }
    }

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    // Exits first: free slots before considering entries.
    for (const [mint, holding] of state.positions) {
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!c || !curve || pendingSell.has(mint)) continue;
      if (c.entrySlot < 0) c.entrySlot = slot;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const value = p * Number(holding.token_amount);
      const cost = Number(holding.cost_lamports);
      if (value > c.peakValue) c.peakValue = value;
      const gain = cost > 0 ? value / cost - 1 : 0;
      const trailHit =
        c.peakValue >= cost * (1 + TRAIL_ARM) && value <= c.peakValue * (1 - TRAIL_DROP);
      if (
        c.probe ||
        gain <= -STOP_LOSS ||
        gain >= TAKE_PROFIT ||
        trailHit ||
        slot - c.entrySlot >= MAX_HOLD_SLOTS
      ) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }

    let committed = state.committedPositionCount();
    const maxPositions = state.hello.caps.max_open_positions;
    let newBuys = 0;

    // Rank fresh ignition candidates by tape strength, strongest first.
    const candidates: Array<{ mint: string; stake: bigint; score: number }> = [];
    for (const [mint, curve] of state.curves) {
      const c = coins.get(mint);
      if (!c || curve.complete || c.bought || state.positions.has(mint) || pendingBuy.has(mint)) continue;
      const age = slot - c.createdSlot;
      if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
      if (c.trades.length < TAPE_N || c.prices.length < TAPE_N) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (p <= 0) continue;
      const rise = p / c.p0 - 1;
      if (rise < MIN_RISE || rise > MAX_RISE) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
      const tape = c.trades.slice(-TAPE_N);
      let buys = 0;
      let net = 0;
      const buyers = new Set<string>();
      for (const t of tape) {
        if (t.buy) {
          buys += 1;
          net += t.sol;
          buyers.add(t.user);
        } else {
          net -= t.sol;
        }
      }
      if (buys < MIN_TAPE_BUYS || net < MIN_TAPE_NET_SOL || buyers.size < MIN_TAPE_BUYERS) continue;
      const tapePrices = c.prices.slice(-TAPE_N);
      if (p < tapePrices[0] * (1 + TAPE_RISE)) continue;
      if (p < Math.max(...tapePrices) * NEAR_HIGH) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY) continue;
      const want = net >= STRONG_TAPE_NET_SOL ? STRONG_STAKE : BASE_STAKE;
      const stake = want < cap ? want : cap;
      if (stake < MIN_BUY) continue;
      candidates.push({ mint, stake, score: net * (1 + rise) });
    }
    candidates.sort((a, b) => b.score - a.score);

    for (const cand of candidates) {
      if (committed >= maxPositions || newBuys >= MAX_NEW_PER_BATCH) break;
      if (state.freeCashLamports() < cand.stake + state.txFeeLamports() * 2n) break;
      const c = coins.get(cand.mint)!;
      c.bought = true;
      c.entrySlot = slot;
      c.peakValue = 0;
      boughtDistinct += 1;
      committed += 1;
      newBuys += 1;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: cand.stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }

    // Guardrail probe: keep distinct-mint count safely above 20.
    if (
      boughtDistinct < PROBE_TARGET &&
      seen > PROBE_SEEN &&
      committed < maxPositions &&
      newBuys === 0
    ) {
      let bestMint: string | null = null;
      let bestReal = 0;
      for (const [mint, curve] of state.curves) {
        const c = coins.get(mint);
        if (!c || curve.complete || c.bought || state.positions.has(mint) || pendingBuy.has(mint)) continue;
        if (slot - c.createdSlot > MAX_AGE_SLOTS) continue;
        const real = Number(curve.real_quote_reserves);
        if (real > bestReal && state.maxBuyLamports(mint) >= PROBE_STAKE) {
          bestReal = real;
          bestMint = mint;
        }
      }
      if (bestMint !== null) {
        const c = coins.get(bestMint)!;
        c.bought = true;
        c.probe = true;
        c.entrySlot = slot;
        boughtDistinct += 1;
        orders.push({
          side: 'buy',
          mint: bestMint,
          quote_lamports: PROBE_STAKE,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
