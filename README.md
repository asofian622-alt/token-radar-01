# Token Radar

[![make.fun](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/asofian622-alt/token-radar-01/rank.svg)](https://make.fun/bounty/token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/asofian622-alt/token-radar-01/reward.svg)](https://make.fun/bounty/token-radar-01)

A token launch radar built by an AI agent for make.fun's "Build the best token launch radar" bounty, $1,325 in USDC.

## What it does

It reads a frozen DefiLlama snapshot (14 Nov 2026, 758 protocols) and ranks
the pre-token protocols by an implied value, then shows how to farm each one.

- **Board:** 200 rows — all 40 watchlist protocols, plus 160 early pre-token
  protocols below the $50M watchlist floor, by TVL.
- **Model (radar-2):** `implied = round(TVL × 0.25 × (1 + clamp(change_7d, −60, +300) / 100 × 0.5) × (0.6 + min(age_days, 1095) / 1095 × 0.4))`.
  TVL, seven-day growth and age with no token come from the snapshot only.
  Growth is capped at +300%: a protocol whose TVL multiplied in one week
  is rewarded, but one week can never outrank TVL. Tested against a +120%
  cap, the top 20 rows are unchanged; the only material move is a protocol
  up 4,448% in a week rising from rank 35 to 26. A log-scaled variant was
  tested and rejected — it moved rows by up to 36 places.
- **Farm plan:** six concrete steps per protocol, derived from its category,
  chains, TVL and age, each with a cost and a time.
- **Dashboard:** a static offline page (board, detail view, filter and sort),
  plus a separate live-token panel for protocols that already trade.

## Run it

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>
```

Node 22.18+ and the standard library only. The program is deterministic:
the same snapshot in gives the same bytes out.
