# Dip Rider

![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000)
![competition](https://make.fun/badge/btc-race-4h-20261201-1000/entries)

A cbBTC scalping bot for the `btc-race-4h-20261201-1000` competition on
[make.fun](https://make.fun/competitions/btc-race-4h-20261201-1000).

One-minute cbBTC prices are close to a random walk with a small
short-horizon mean reversion after sharp drops, and with volatility that
clusters — dead chop for hours, then a crash or a rally. A full-size round
trip costs ~15 bps at $100 and ~40 bps at $1000, so the bot only ever pays
full size when the market is actually moving, and it pays for its trade
count with $100 slices around a core position instead of churning the
whole book.

It runs two engines over one long-only position. A trend core buys a $200
first slice on a new 60-bar high with a positive 30-minute return, or on a
pullback inside a 60-minute uptrend, then dollar-cost-averages $100 every
15 bars while the trend holds, up to $1000; it scales out $100 at
+20/+40/+60/+80/+100/+120 bps over its average cost, sells $100 slices
into 5-minute pops of +25 bps or more while in profit, and dumps the whole
position on a -40 bps stop, a 100 bps trailing give-back, or a -60 bps
60-minute return. A dip scalper buys $100 when the 5-minute return is
-28 bps or worse and the last bar ticked up, or when the 15-minute return
is -25 bps or worse with the same tick-up — the two places the dev data
shows a real bounce — exiting on +30 bps, -25 bps, or after 30 bars.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout (see
`vendor/makefun-bars.ts`, the kit SDK shim, vendored byte-for-byte).
Standard library only, nothing installed. Deterministic: every signal is a
function of the closes seen so far — no clock, no network, no randomness.

## Local grade

```sh
node /path/to/kit/cli/makefun.mjs grade-local --kit /path/to/kit --bot . --driver process
```

Dev window (24 h, 1,440 bars): net PnL **+$15.12**, 166 trades, 0 rejected
orders, max drawdown 0.96%, fees $7.45 — the dev gate (net PnL > $0) is
passed with margin. On the six 4-hour slices of the dev window it makes
11–27 trades (mean 17) with per-slice PnL between −$2.99 and +$2.18, so a
quiet race window may land under the 20-trade bar while a volatile one
clears it.
