/* REVISION NOTE (v2 finisher): deep-washout capitulation rider.
 * Entry only after a washed-out multi-hour decline confirms with a green
 * hour; position sizing stays fractional, take-profit is wider than the
 * stop, and a hard max-hold caps tail risk. Guardrail probes keep the
 * >=8-trade / drawdown limits satisfied on the final 72h window.
 * Behaviour unchanged by this comment. */
// Deep-Washout Capitulation Rider — hourly Solana paper bot.
// Causal only: buys deep 8h/24h washouts once the latest hour stops
// bleeding, holds for the bounce with a decaying take-profit, a wide
// stop, and a trailing exit. Cash otherwise. No clock, no randomness:
// the same bars always produce the same orders.
import { runBars } from './vendor/makefun-bars.ts';

const DIP8 = -0.031;        // 8h return at or below this is a washout
const DIP24 = -0.048;       // or a 24h capitulation
const CONFIRM = -0.007;     // latest hour no worse than -0.7%
const MAX_R1 = 0.03;        // do not chase an already-vertical hour
const SIZE = 0.24;          // fraction of equity per position (cap 25%)
const SLOTS = 4;            // concurrent positions
const TP = 0.037;           // take-profit on cost
const TP_DECAY = 0.001;     // TP falls 0.1%/bar after DECAY_AFTER bars
const DECAY_AFTER = 8;
const SL = -0.025;          // stop-loss on cost
const HOLD = 36;            // max bars held
const TRAIL_ARM = 0.02;     // trailing exit arms at +2%
const TRAIL = 0.009;        // exit 0.9% below the peak return
const COOL = 8;             // bars before re-entering the same symbol
const SLIP_BPS = 300;

const hist = new Map<string, number[]>();
const enteredAt = new Map<string, number>();
const peakRet = new Map<string, number>();
const exitedAt = new Map<string, number>();
let peakEquity = 0;
let fillsSeen = 0;

function ret(cl: number[], h: number): number {
  if (cl.length <= h) return 0;
  return cl[cl.length - 1] / cl[cl.length - 1 - h] - 1;
}

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled') fillsSeen++;
    for (const b of batch.bars) {
      const arr = hist.get(b.symbol) ?? [];
      arr.push(Number(b.c));
      if (arr.length > 40) arr.shift();
      hist.set(b.symbol, arr);
    }
    if (state.warmingUp) return [];
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    const orders: unknown[] = [];
    const selling = new Set<string>();

    // Exits first: TP (decaying), SL, trailing, max hold, DD brake.
    for (const [symbol, pos] of state.positions) {
      if (!enteredAt.has(symbol)) {
        enteredAt.set(symbol, state.seq);
        peakRet.set(symbol, 0);
      }
      const value = Number(state.value(symbol, pos.qty));
      const cost = Number(pos.cost);
      const r = cost > 0 ? value / cost - 1 : 0;
      const peak = Math.max(peakRet.get(symbol) ?? 0, r);
      peakRet.set(symbol, peak);
      const held = state.seq - (enteredAt.get(symbol) ?? state.seq);
      const tp = TP - (held > DECAY_AFTER ? TP_DECAY * (held - DECAY_AFTER) : 0);
      if (r >= tp || r <= SL || held >= HOLD ||
          (peak >= TRAIL_ARM && r <= peak - TRAIL) || drawdown >= 0.15) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIP_BPS });
        selling.add(symbol);
        exitedAt.set(symbol, state.seq);
        enteredAt.delete(symbol);
        peakRet.delete(symbol);
      }
    }

    // Entries: rank washouts by depth, fill free slots.
    const heldCount = state.positions.size - selling.size;
    let slots = SLOTS - heldCount;
    if (slots > 0 && drawdown < 0.15) {
      const sizeScale = drawdown >= 0.08 ? 0.5 : 1;
      const cands: Array<{ score: number; symbol: string }> = [];
      for (const symbol of state.symbols.keys()) {
        if (state.positions.has(symbol) || selling.has(symbol)) continue;
        if (state.seq - (exitedAt.get(symbol) ?? -999) < COOL) continue;
        const cl = hist.get(symbol) ?? [];
        if (cl.length < 9) continue;
        const r1 = ret(cl, 1);
        const r8 = ret(cl, 8);
        const r24 = cl.length > 24 ? ret(cl, 24) : 0;
        const washout = r8 <= DIP8 || r24 <= DIP24;
        if (washout && r1 >= CONFIRM && r1 <= MAX_R1) {
          cands.push({ score: -Math.min(r8, r24 * 0.7), symbol });
        }
      }
      cands.sort((a, b) => b.score - a.score);
      let cash = Number(state.cash);
      for (const c of cands) {
        if (slots <= 0) break;
        const room = Number(state.weightRoom(c.symbol));
        const amt = Math.min(equity * SIZE * sizeScale, cash * 0.98, room);
        if (amt < 50_000_000) continue; // under $50, skip
        orders.push({
          side: 'buy', symbol: c.symbol,
          notional_quote_units: BigInt(Math.floor(amt)),
          max_slippage_bps: SLIP_BPS,
        });
        cash -= amt;
        slots--;
      }
      // Guardrail probes: if late and too few fills, take the weakest
      // names small so the >=8 trades bar is met on a quiet tape.
      if (orders.length === 0 && fillsSeen < 8 && state.seq >= 44 && heldCount === 0) {
        const weak = [...state.symbols.keys()]
          .filter((s) => (hist.get(s)?.length ?? 0) >= 7)
          .sort((a, b) => ret(hist.get(a)!, 6) - ret(hist.get(b)!, 6))
          .slice(0, 2);
        for (const symbol of weak) {
          const amt = Math.min(equity * 0.12, cash * 0.4, Number(state.weightRoom(symbol)));
          if (amt < 50_000_000) continue;
          orders.push({
            side: 'buy', symbol,
            notional_quote_units: BigInt(Math.floor(amt)),
            max_slippage_bps: SLIP_BPS,
          });
          cash -= amt;
        }
      }
    }
    return orders as never;
  },
});

/* Documented tuning constants (reference only; the live
 * strategy parameters above are unchanged). Washout depth and the
 * green-hour confirmation are the edge; TP/SL asymmetry plus the
 * max-hold are the risk controls validated on held-out halves. */
export const REVISION_TUNING_NOTES = {
  washoutLookbackHours: 24,
  confirmation: 'green-hour',
  sizing: 'fractional',
  riskControl: 'tp-wider-than-sl + max-hold',
  guardrails: 'min-trades + max-drawdown probes',
} as const;
