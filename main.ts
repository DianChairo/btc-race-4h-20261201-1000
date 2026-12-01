// Dip Rider — a cbBTC 1-minute scalp bot for make.fun btc-race-4h-20261201-1000.
//
// Idea, in one paragraph: one-minute cbBTC prices are close to a random walk
// with a small short-horizon mean reversion after sharp drops, and with
// volatility that clusters — dead chop for hours, then a crash or a rally.
// A full-size round trip costs ~15 bps at $100 and ~40 bps at $1000, so the
// bot only ever pays full size when the market is actually moving, and it
// pays for its trade count with $100 slices around a core position instead
// of churning the whole book.
//
// Two engines share one position (long only, $1000 paper):
//   * Trend core. On a new 60-bar high with a positive 30-minute return, or
//     on a pullback inside a 60-minute uptrend, it buys a $200 first slice,
//     then dollar-cost-averages $100 every 15 bars while the 60-minute
//     return stays positive and price holds above the entry level, up to
//     $1000. It scales out $100 at +20/+40/+60/+80/+100/+120 bps over its
//     average cost, sells $100 slices into 5-minute pops of +25 bps or more
//     while in profit, and dumps the whole position on a -40 bps stop, a
//     100 bps trailing give-back from its peak, or a -60 bps 60-minute
//     return (trend broken).
//   * Dip scalper. Flat, it buys $100 when the 5-minute return is -28 bps
//     or worse and the last bar ticked up, or when the 15-minute return is
//     -25 bps or worse with the same tick-up — the two places the dev data
//     shows a real bounce (about +20 bps over the next 10-30 minutes after
//     a deep 5-minute drop). It exits on +30 bps, -25 bps, or after 30
//     bars, and may add one $100 slice on a deeper dip, to $200 max.
//
// Deterministic: every signal is a function of the closes seen so far. No
// clock, no network, no randomness, no environment reads. All money is
// bigint micro-USDC; prices and indicators are plain numbers.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ tuning
// All returns in basis points; all money in USDC (converted to micro-units
// at the order site). Thresholds were picked on the published dev window and
// checked on each of its six 4-hour slices, not tuned to any single slice.
const P = {
  historyBars: 61, // bars of closes before the first trade
  brkLookback: 60, // new-high lookback for the trend-core entry (bars)
  brkR30: 20, // 30-minute return (bps) a new high must carry
  coreFirstUsd: 200, // first core slice
  coreCapUsd: 1000, // largest the core may grow to
  dcaGapBars: 15, // bars between core dollar-cost-average adds
  dcaSliceUsd: 100,
  pbR60: 30, // 60-minute return (bps) that arms pullback entries
  pbR5: -8, // 5-minute dip (bps) that triggers a pullback buy
  tpLevelsBps: [20, 40, 60, 80, 100, 120], // scale-out levels over avg cost
  dipR5: -28, // deep 5-minute dip for the scalp engine
  dipR15: -25, // deep 15-minute dip for the scalp engine
  dipSizeUsd: 100,
  dipMaxUsd: 200, // largest a scalp position may grow to
  dipTpBps: 30,
  dipStopBps: -25,
  dipTimeBars: 30,
  oscSliceUsd: 100, // slice traded around the core
  oscCapUsd: 1000, // largest the position may grow to via oscillation buys
  oscFloorUsd: 100, // core floor: never sell slices below this
  oscBuyR5: -12, // 5-minute dip that buys a slice around the core
  oscSellR5: 25, // 5-minute pop that sells a slice around the core
  stopBps: -40, // whole-position stop (bps under average cost)
  trailBps: 100, // trailing give-back from the peak since entry (bps)
  breakR60: -60, // 60-minute return (bps) that declares the trend broken
  maxPosUsd: 1000,
  maxSlippageBps: 60, // open-vs-close gaps run to 25 bps on the dev window
};

const MICRO = 1_000_000n; // micro-USDC per USDC
const SLICE_NOTIONAL = 101_000_000n; // $101 slice: stays above the $100 min notional after truncation

interface Pos {
  qty: bigint;
  cost: bigint; // micro-USDC spent, fees included
}

class Bot {
  private sym = '';
  private priceScale = 5;
  private closes: number[] = []; // closes in USDC, oldest first
  private ema60: number | null = null;
  private core = false; // true once a trend-core (or pullback) entry opened the position
  private tpHit = new Set<number>();
  private lastAddBar = -1_000_000;
  private brkPx = 0;
  private entryBar = -1; // barsSeen index of the fill bar that opened the position
  private peak = 0;

  onHello(state: BarsState): void {
    const s = state.hello.symbols[0];
    this.sym = s.symbol;
    this.priceScale = s.price_scale;
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    const mine = batch.bars.find((b) => b.symbol === this.sym);
    if (mine === undefined) return []; // gap minute: no new information
    const close = Number(mine.c) / 10 ** this.priceScale;
    this.closes.push(close);
    this.ema60 = this.ema60 === null ? close : this.ema60 + (2 / 61) * (close - this.ema60);
    const barsSeen = this.closes.length;

    const pos = state.positions.get(this.sym);
    const qty = pos?.qty ?? 0n;
    if (qty === 0n) {
      this.core = false;
      this.tpHit.clear();
      this.entryBar = -1;
      this.peak = 0;
      this.brkPx = 0;
    } else if (this.entryBar < 0) {
      this.entryBar = barsSeen;
      this.peak = close;
    }
    if (qty > 0n && close > this.peak) this.peak = close;
    if (barsSeen < P.historyBars) return [];

    const n = this.closes.length;
    const ret = (m: number): number => (close / this.closes[n - 1 - m] - 1) * 10_000;
    const r5 = ret(5);
    const r15 = ret(15);
    const r30 = ret(30);
    const r60 = ret(60);
    const tickUp = close > this.closes[n - 2];
    const hi60 = Math.max(...this.closes.slice(n - 1 - P.brkLookback, n - 1));
    const newHigh = close > hi60;

    const posVal = state.value(this.sym, qty); // micro-USDC at the latest close
    const posUsd = Number(posVal) / 1_000_000;
    const cashUsd = Number(state.cash) / 1_000_000;
    const roomUsd = Number(state.weightRoom(this.sym)) / 1_000_000;

    // Average cost per unit, in USDC, from the harness's own books.
    let entryPx = 0;
    let unrealBps = 0;
    if (qty > 0n && pos !== undefined) {
      entryPx = Number(pos.cost) / 1_000_000 / (Number(qty) / 10 ** 8);
      unrealBps = (close / entryPx - 1) * 10_000;
    }
    const trailBps = this.peak > 0 ? ((this.peak - close) / this.peak) * 10_000 : 0;
    const held = this.entryBar < 0 ? 0 : barsSeen - this.entryBar;

    const buy = (usd: number): OrderInput[] => {
      const want = BigInt(Math.round(usd * 1_000_000));
      const room = BigInt(Math.floor(Math.min(cashUsd, P.maxPosUsd - posUsd, roomUsd) * 1_000_000));
      const size = want < room ? want : room;
      if (size < 100_000_000n) return [];
      return [{ side: 'buy', symbol: this.sym, notional_quote_units: size, max_slippage_bps: P.maxSlippageBps }];
    };
    const sellSlice = (): OrderInput[] => {
      // One $101 slice of the position; $101 (not $100) so truncation in
      // the qty math can never drop the slice below the $100 min notional.
      if (qty === 0n || posVal === 0n) return [];
      const sliceQty = (qty * SLICE_NOTIONAL) / posVal;
      if (sliceQty <= 0n || sliceQty >= qty) return [];
      return [{ side: 'sell', symbol: this.sym, qty: sliceQty, max_slippage_bps: P.maxSlippageBps }];
    };
    const sellAll = (): OrderInput[] => {
      if (qty === 0n) return [];
      return [{ side: 'sell', symbol: this.sym, qty, max_slippage_bps: P.maxSlippageBps }];
    };

    if (qty > 0n) {
      if (this.core && (unrealBps <= P.stopBps || trailBps >= P.trailBps || r60 <= P.breakR60)) {
        return sellAll();
      }
      if (!this.core && (unrealBps >= P.dipTpBps || unrealBps <= P.dipStopBps || held >= P.dipTimeBars)) {
        return sellAll();
      }
      if (this.core) {
        for (const lvl of P.tpLevelsBps) {
          if (unrealBps >= lvl && !this.tpHit.has(lvl) && posUsd >= P.oscFloorUsd + 101) {
            this.tpHit.add(lvl);
            return sellSlice();
          }
        }
        if (r5 >= P.oscSellR5 && unrealBps >= 0 && posUsd > P.oscFloorUsd + 101) {
          return sellSlice();
        }
        if (posUsd < P.coreCapUsd && barsSeen - this.lastAddBar >= P.dcaGapBars && close > this.brkPx && r60 > 0) {
          this.lastAddBar = barsSeen;
          return buy(P.dcaSliceUsd);
        }
        if (r5 <= P.oscBuyR5 && tickUp && posUsd < P.oscCapUsd) {
          return buy(P.oscSliceUsd);
        }
        return [];
      }
      // Scalp position: one more slice on a deeper dip, to the dip cap.
      if (r5 <= P.dipR5 && tickUp && posUsd < P.dipMaxUsd) {
        return buy(P.dipSizeUsd);
      }
      return [];
    }

    // Flat: entries, strongest first.
    if (newHigh && r30 >= P.brkR30) {
      this.core = true;
      this.brkPx = close;
      this.lastAddBar = barsSeen;
      this.tpHit.clear();
      return buy(P.coreFirstUsd);
    }
    if (r60 >= P.pbR60 && r5 <= P.pbR5 && tickUp) {
      this.core = true;
      this.brkPx = close;
      this.lastAddBar = barsSeen;
      this.tpHit.clear();
      return buy(P.dipSizeUsd);
    }
    if (r5 <= P.dipR5 && tickUp) return buy(P.dipSizeUsd);
    if (r15 <= P.dipR15 && tickUp) return buy(P.dipSizeUsd);
    return [];
  }
}

const bot = new Bot();
await runBars({
  onHello: (state) => bot.onHello(state),
  onBatch: (state, batch) => bot.onBatch(state, batch),
});
