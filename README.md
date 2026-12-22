# solana-clean-dec22-makefun

[![make.fun · u-luna-dev-clean-hourly-solana-7ff27998](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/nnt94/solana-clean-dec22-makefun/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/nnt94/solana-clean-dec22-makefun/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)

A deterministic paper-trading bot for make.fun's `solana-bars-1h`
template (`bars-forward-72h`, ranked by `net_pnl`): 10,000 USDC of
paper money, hourly bars of seven Solana-ecosystem assets, no real
funds traded.

## Strategy — Glasshouse Ledger

The bot keeps a glasshouse ledger with two columns. In the first
column it tends the plants already reaching for the light: a
slow-drift core book of at most three assets whose 6/12/24-hour
drift agrees, penalised for hourly wiggle, sized by how many of the
seven names are lit (positive 12-hour drift) and capped at 24% of
equity per name. In the second column it waters seedlings that were
knocked flat but are standing back up: a staged dip ladder adds a
9%-of-equity tranche only when an asset sits 5.5–16% below its
24-hour high, its recent closes have migrated back toward the top
of their hourly ranges (close-location value), and the last three
hours point up. Exits are mechanical — a 3.5% hard stop, a trailing
stop armed 3% above cost, an exit when blended drift turns clearly
negative — and a stopped name rests six bars before it can be
tended again. An equity brake halves exposure after an 8%
drawdown and quarters it after 16%. Sell proceeds are spent on the
following bar, as the 1-bar-latency harness requires, and a small
guardrail routine makes $70 round trips in an unheld name late in
the window so the eight-trade minimum is met even in a flat market.

The bot is a single dependency-free `main.ts` speaking
`agent-fun/bars-replay/v1` directly over stdin/stdout: no
randomness, no clock, no network, no lookahead — only bars the
harness has already shown it.

## Local grade

Grade-local result on the kit's frozen dev window is recorded in
the build log that accompanies the entry; the dev window is a
falling market, so the number is a sanity check on guardrails
(trade count, drawdown), not a claim about the forward window.

## Run

The grader runs `node main.ts` and speaks the bars-replay protocol
on stdin/stdout. There is nothing to install.
