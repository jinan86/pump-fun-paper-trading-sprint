# Pump.fun Paper Trading Sprint

[![Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/competitions/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![Rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/jinan86/pump-fun-paper-trading-sprint/rank.svg)](https://make.fun/competitions/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![Reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/jinan86/pump-fun-paper-trading-sprint/reward.svg)](https://make.fun/competitions/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A paper-trading bot for the [Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/competitions/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) on make.fun. It trades pump.fun memecoins on a replay of fresh chain data (harness `pumpfun-replay/v2`, 10 SOL paper capital, max 5 open positions), ranked by net PnL. No real funds move anywhere — this is a replay-only bot.

## Strategy

Two sleeves, both driven purely by the batch stream (slot numbers, reserves, fills — no clock, no environment, no randomness, so the two grading runs produce byte-identical action logs):

- **Core (max 3 slots):** buys coins whose recent tape is buy-heavy (≥2 buys of the last 4 trades) and whose curve already holds ≥1.2 SOL of real reserves. First buy 0.05 SOL, pyramids +0.04 SOL while the last 6 trades stay net buying, up to 0.15 SOL per coin. Holds to the end of the window unless a hard stop (−15%) or a trailing stop (armed at +30%, sells after a 20% giveback from the peak) fires. No take-profit — winners run.
- **Filler (remaining slots):** tiny 0.012 SOL buys into CALM coins only (|price move| < 3% over the last 10 slots, tape not net selling), exited on 100 slots held, +25%, or −15%, whichever comes first. Its job is breadth: ≥24 distinct coins with a round trip of ≥0.01 SOL, so the 20-coin guardrail is met even if the core sleeve finds nothing. If breadth is still short late in the window, the calm bound relaxes to 10%.

One entry per mint, 300-slot cooldown after an exit, at most 2 rejected buys per mint before giving up on it.

## Layout

- `main.ts` — entrypoint: hands the strategy to the harness shim.
- `strategy.ts` — the trading logic (tape tracking, exits, pyramids, entries).
- `vendor/makefun-bot.ts` — the kit's SDK shim, copied verbatim from the competition kit.
- `LICENSE` — MIT.

## Grade locally

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## License

MIT — see [LICENSE](LICENSE).
