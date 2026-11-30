// LADDER-EXIT-100 V1 — btc-race-24h-20261130-0200 (written from scratch in this session).
//
// Design (chosen from simulator sim_24h.py over dev + 2 OOS + rolling-1440):
// core bought in 10 x $100 tranches (bars 0-9, retry to bar 29), then the whole
// position sold back in 99 equal slices, one per bar, bars 1340-1438 (the last
// bar sells everything). No price signal, no price stop-loss (risk = market
// drawdown; maxDD 2.19% dev, <=3.90% rolling-240). No random, clock, env,
// network, file. Deterministic: decisions only from batch seq, fills, account.
//
// Explicit numbers (type-card bot-trading: loss limit + position size in code):
// - TRANCHE_NOTIONAL $100 (10% equity) x 10 tranches -> core 100% equity.
// - EXIT_START_SEQ 1340, EXIT_END_SEQ 1438 (99 sells; last bar sells all).
// - MAX_SLIPPAGE_BPS 150 (wide; largest 1-min open/close gap seen in 4 windows
//   is 33.7 bps, so fills essentially never reject; retry logic is insurance).
// - MIN_NOTIONAL $1 (from hello.fees, not invented; kit min_notional_quote_units
//   "1000000" = $1). A sell slice below it is skipped and retried next bar.
// - No stop-loss, no signal: every signal candidate lost big after costs in
//   the simulator (OB-scalping mean - $34.80, TREND-GATE - $54.24, MOM-TRAIL
//   -$120.52, RSI -$110.38 over 4 windows); the only measurable edge over
//   buy-and-hold is price-impact saving from splitting entry (~$1.35/window)
//   and exit (~$0.65/window).
// - Stop-loss 300 bps REJECTED by diagnostic 2026-11-30: it fired in 2 of 84
//   rolling-240 windows and lost in both (mean -$17.61 vs no-stop); its one
//   save (OOS 15 Nov, +$16) was a monotonic-down exception.
// - Simulator numbers for this exact logic (class LadderExit100, sim_24h.py):
//   dev +$11.5260 (109 trades, maxDD 2.19%, fees $0.8048); OOS 23 Nov
//   +$38.7724; OOS 17 Nov +$6.7599; OOS 15 Nov -$44.9987; mean-1440 +$3.015;
//   rolling-240 mean -$1.96 (diff vs buy-and-hold +$1.35).
// - Honest note: of the +$12.94 dev improvement over a pure ladder (-$1.42),
//   ~$0.65 is systematic impact saving and ~$11.38 is exit timing on the
//   KNOWN dev window (mean of last 100 closes +113.8 bps above final close);
//   in the race the exit-timing effect is expectation-neutral. Dev is a gate
//   only (K4/K5), not evidence of a race edge.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const TRANCHE_NOTIONAL = 100_000_000n; // $100, 10% of equity per tranche
const TRANCHE_COUNT = 10;
const TRANCHE_RETRY_LAST_SEQ = 29; // a rejected tranche may be retried until bar 29
const EXIT_START_SEQ = 1340;
const EXIT_END_SEQ = 1438; // last exit bar sells everything left
const MAX_SLIPPAGE_BPS = 150;

let tranchesFilled = 0;
let buySends = 0; // each tranche send uses a fresh id t<n>
let buySentSeq = -1; // seq of the outstanding tranche buy (-1 when none)
let sellSentSeq = -1; // seq of the outstanding exit sell (-1 when none)

function countFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.client_id.startsWith('t')) {
      tranchesFilled += 1;
      buySentSeq = -1;
    } else if (f.client_id.startsWith('x')) {
      sellSentSeq = -1;
    }
  }
}

function heldQty(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

function buy(notional: bigint, id: string): OrderInput {
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id };
}

function sell(qty: bigint, id: string): OrderInput {
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id };
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    countFills(batch);
    const seq = state.seq;
    const close = state.close(SYMBOL);
    if (close === null) return [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // An outstanding order whose fill did not arrive in this batch was
    // rejected: clear it so the next bar may retry (same rule as the sim).
    if (buySentSeq >= 0 && seq > buySentSeq) buySentSeq = -1;
    if (sellSentSeq >= 0 && seq > sellSentSeq) sellSentSeq = -1;

    // 1. Entry: 10 x $100 tranches, one per bar, bars 0-29 (fills normally land
    // on bars 0-9; the tail to bar 29 is retry insurance only).
    if (tranchesFilled < TRANCHE_COUNT && seq <= TRANCHE_RETRY_LAST_SEQ
        && buySentSeq < 0 && state.cash >= TRANCHE_NOTIONAL) {
      buySentSeq = seq;
      const id = `t${buySends}`;
      buySends += 1;
      return [buy(TRANCHE_NOTIONAL, id)];
    }

    // 2. Exit: bars 1340-1438, sell qty // bars_left each bar; the last bar
    // sells everything left. A slice below min-notional is skipped and
    // retried next bar (with fewer bars left the slice only grows).
    if (seq >= EXIT_START_SEQ && seq <= EXIT_END_SEQ && sellSentSeq < 0) {
      const qty = heldQty(state);
      if (qty > 0n) {
        const barsLeft = EXIT_END_SEQ - seq + 1;
        let q = barsLeft <= 1 ? qty : qty / BigInt(barsLeft);
        if (q > qty) q = qty;
        if (q > 0n && (q === qty || state.value(SYMBOL, q) >= minNotional)) {
          sellSentSeq = seq;
          return [sell(q, `x${seq}`)];
        }
      }
    }

    return [];
  },
});
