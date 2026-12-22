# Simulation fixtures

Requests to `POST /simulate` (`<name>.sim.json`) and the answers the simulator gave on a fork of mainnet
(`<name>.result.json`). Both follow the contract in `packages/core/src/sim.ts` and `crates/sim/src/types.rs`, and these
files are its source of truth:

- `cargo test -p sim` checks that every pair follows the contract.
- `SOLANA_RPC_URL=... cargo test -p sim --release -- --ignored` runs each request again on a fork of mainnet as it is
  now, and checks the verdict, the error and the size.

The positions and pools are live mainnet accounts, so compute units move from slot to slot. If a position is closed or
repaid, its fixture stops passing and another position has to take its place. Every request delivers 1 USDC
(`1000000`) to `3giHp8wAqP8khAKkhLDJqGWJvUpmwTPp8zwgh12WpVz7`, the web's stand-in for the intermediary (`STAND_IN` in
`apps/web/src/recipe.ts`).

To run one against a simulator (see [crates/sim/README.md](../crates/sim/README.md)):

```bash
curl -sS localhost:8790/simulate -H 'content-type: application/json' -H "x-sim-token: $SIM_TOKEN" \
  --data-binary @fixtures/klend-repay.sim.json
```

## klend (Kamino Lend)

These requests come from the web: `GET /api/kamino/<wallet>`, then `rescueRecipe`, then `simulationRequest`. Two were
then broken by hand to show a failure. Accounts and measurements are in
[recipes/kamino-rescue/ACCOUNTS.md](../recipes/kamino-rescue/ACCOUNTS.md).

| Fixture                       | What                                                               | Verdict |      CU | Bytes |
| ----------------------------- | ------------------------------------------------------------------ | ------- | ------: | ----: |
| `klend-repay`                 | Repay of a SOL / USDC position on the main market                  | ok      | 115,948 |   934 |
| `klend-repay-farm`            | A JLP / USDC position whose USDC debt has a farm                   | ok      | 129,942 |  1030 |
| `klend-repay-elevation-group` | A USDT / USDC position in elevation group 1, with the repay's remaining accounts | ok | 130,940 | 935 |
| `klend-repay-six-reserves`    | A position with six reserves: over Connect's 200k                  | warn    | 250,028 |  1134 |
| `klend-repay-wrong-market`    | `klend-repay` with the JLP market in the repay: the demo failure   | fail    |  70,330 |   966 |
| `klend-repay-no-refresh`      | The repay of `klend-repay` alone, without the refreshes            | fail    |  21,635 |   821 |
| `klend-repay-lookup-table`    | `klend-repay` with a lookup table from mainnet: a v0 message       | ok      | 115,475 |   722 |

The lookup table, `284iwGtA9X9aLy3KsyV8uT2pXLARhYbiSi5SiM2g47M2`, comes from recent klend transactions on mainnet, and
its owner is not known. If it is closed, the fixture fails with `Lookup table … does not exist on mainnet`, and another
table has to take its place. See [ACCOUNTS.md](../recipes/kamino-rescue/ACCOUNTS.md).

## Three more programs

Each of these swaps the delivered 1 USDC to SOL, which stays with the intermediary as wSOL. Each one went through the
web's own code, with no code written for the program:

1. `GET /api/idl/<program>` reads the IDL on chain.
2. `parseStored` and `checkCompat` check the step.
3. `resolveStep` and `buildInstruction` build it.
4. `simulationRequest` writes the request.

The only things typed in were step data: arguments, the pool's accounts, and the remaining accounts. `recipeCode`
exports each one as a recipe. The Meteora pools come from Jupiter's quote for USDC to SOL, restricted to each DEX. The
Whirlpool comes from Orca's list of pools, chosen for its wide tick spacing.

| Fixture                        | Program and instruction                                               | Verdict |     CU | Bytes |
| ------------------------------ | --------------------------------------------------------------------- | ------- | -----: | ----: |
| `meteora-damm-v2-swap`         | Meteora DAMM v2 (`cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG`) `swap` | ok      | 31,163 |   872 |
| `meteora-dlmm-swap`            | Meteora DLMM (`LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo`) `swap`    | ok      | 51,701 |  1038 |
| `orca-whirlpool-swap`          | Orca Whirlpools (`whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc`) `swap_v2` | ok   | 48,484 |   989 |
| `orca-whirlpool-swap-slippage` | The same with a minimum out of 1 SOL                                  | fail    | 41,373 |   989 |

The failing one shows a program error named from that program's IDL:
`Step 1 of 1 (swap_v2) failed: AmountOutBelowMinimum: Amount out below minimum threshold` (6036). With a minimum that is
too high, DAMM v2 fails the same way with `ExceededSlippage` (6002).

The intermediary has no wSOL account, so Connect opens one: the step references the wSOL mint and the intermediary's
account of it, and that is what makes Connect add the opening. It accounts for 16.5k of each CU figure above.

### What it took

- **Pools that tolerate a price move.** A swap names the arrays of bins or ticks it may touch, and fails once the price
  has left them: DLMM with `AccountNotEnoughKeys` on `bin_array`. The first DLMM pool had a bin step of 2 and lasted
  minutes. The second had a step of 8 and five bin arrays, enough for 13% either way, and failed when SOL fell from 94
  to 61 USDC. Since 2026-12-23 the fixture uses a pool with a bin step of 80, whose five arrays hold from 67% below 61
  USDC to five times above it. The Whirlpool has a tick spacing of 64, so one tick array spans 5632 ticks; its three
  were given again that day and hold from 44% below to three times above. Past that, the arrays have to be given again.
- **`swap_v2`, not `swap`, on Whirlpools.** `swap` does not reference the mints, so Connect would not open the
  intermediary's wSOL account and the swap would have nowhere to send its output.
- **A fixed amount on DAMM v2.** Its amounts are fields of a struct argument (`_params.amount_in`), and `amountArg` takes
  only a top-level integer, so the step spends exactly 1 USDC. DLMM's `amount_in` and Whirlpool's `amount` take the
  amount delivered.
- **A minimum out of 1.** `min_amount_out`, `other_amount_threshold` and `minimum_amount_out` are 1 lamport here, so the
  fixtures do not depend on the price. A real recipe sets a real minimum.

### The intermediary's own accounts

`resolveAccounts` finds every token account of the intermediary on all three, so each recipe works for whoever runs it:

- Whirlpools `token_owner_account_a` and `_b`, through `token_mint_a` and `_b`.
- DLMM `user_token_in` is the account of the funded mint, and `user_token_out` that of the other mint of the pair.
- DAMM v2 `input_token_account` and `output_token_account`, the same way, with each side's token program.

## Six more programs

Added on 2026-12-23. Same path as the three swaps: the recipe is an IDL and step data, `parseStored` accepts it,
`simulationRequest` writes the request. The accounts were read from the state of the pool, vault or custody on chain.

| Fixture                 | Program and instruction                                                               | Verdict |      CU | Bytes |
| ----------------------- | ------------------------------------------------------------------------------------- | ------- | ------: | ----: |
| `kamino-vault-deposit`  | Kamino Vaults (`KvauGMspG5k6rtzrqqn7WNn3oZdyKqLKwK2XWQ8FLjd`) `deposit`               | ok      | 158,205 |   729 |
| `jupiter-jlp-buy`       | Jupiter Perps (`PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu`) `add_liquidity2`        | ok      | 138,918 |   758 |
| `jupiter-lend-deposit`  | Jupiter Lend (`jup3YeL8QhtSx1e253b2FDvsMNC87fDrgQZivbrndc9`) `deposit`                | ok      |  76,100 |   995 |
| `meteora-vault-deposit` | Meteora Vaults (`24Uqj9JCLxUeoC3hGfh5W3s9FM9uCHDS2SG3LYwBpyTi`) `deposit`             | ok      |  31,915 |   769 |
| `raydium-clmm-swap`     | Raydium CLMM (`CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK`) `swap_v2`               | ok      |  62,445 |  1150 |
| `raydium-cpmm-swap`     | Raydium CPMM (`CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C`) `swap_base_input`       | ok      |  40,659 |   903 |

- **Where the IDLs come from.** Kamino Vaults, Jupiter Perps and Meteora Vaults publish theirs on chain. Raydium and
  Jupiter Lend do not: theirs are from `raydium-io/raydium-idl` and `jup-ag/jupiter-lend`.
- **What was added to an IDL.** Four of them do not say whose token accounts an instruction takes, so nothing could fill
  them in for whoever runs the recipe. The recipe's copy of the IDL carries the seeds of an associated token account for
  these: `user_token_ata` and `user_shares_ata` (Kamino Vaults), `funding_account` and `lp_token_account` (Jupiter
  Perps), `depositor_token_account` and `recipient_token_account` (Jupiter Lend), `user_token` and `user_lp` (Meteora
  Vaults). Nothing else in an IDL is changed.
- **Lookup tables.** `add_liquidity2` takes the six custodies of the pool with their oracles: 1435 bytes, over the 1232
  limit. With `9xwuyEDMEV6Nyya9o3VQNkFusR1V56ntk3LcPAkPXbAt`, a table that recent JLP transactions on mainnet use, it is
  758. Who owns that table is not known. Kamino's deposit uses the table its vault names. If a table is closed, the
  fixture fails and another has to take its place.
- **How far the price may move.** The Raydium CLMM pool has a tick spacing of 120, so the five tick arrays of the recipe
  hold from 78% below the price of the day (SOL at 61 USDC) to seven times above it. That costs its 1% fee: the pool
  with the most liquidity charges 0.04%, but has a tick spacing of 1, and five of its arrays cover 3% of price in all.
- **Fixed amounts.** `add_liquidity2` takes its amount in a struct, so the step spends exactly 1 USDC, as DAMM v2 does.
  The other five take the amount delivered.
- **Limits.** Minimums out are 1, as above. The vault and Jupiter Lend deposits have no minimum of their own, except
  `minimum_lp_token_amount` of Meteora Vaults. Kamino Vaults has a second instruction with one,
  `deposit_with_min_shares_out`.

## Ready recipes

The ten recipes of `/recipes` each have a `.recipe.json`: the recipe in the form the web stores, every account and
argument filled in. `/build?recipe=<fixture>` opens one in the builder, which offers the first four itself. Each builds
exactly the instructions of its `.sim.json` for the stand-in, and only addresses of the actual intermediary for any other
(`apps/web/src/features/builder/examples.test.ts`).

## The demo failure

`klend-repay-wrong-market` changes one account: in step 4, `repay_obligation_liquidity_v2`, it replaces
`repay_accounts.lending_market` with the JLP market `DxXdAyU3kCjnyggvHmY5nAwg5cRbbmdyX3npfDMjjMek`, while the obligation
belongs to the main market. The web signs this recipe, Connect delivers the USDC, and the transaction fails on Solana
with an error that does not depend on prices or timing:

```
Step 4 of 4 (repay_obligation_liquidity_v2) failed: ConstraintHasOne: A has one constraint was violated (account obligation)
```

Connect then reports `OPERATION_FAILED`, and the web offers Refund. On screen it is the simplest failure to explain: the
repay points at a market the position is not in. `klend-repay-no-refresh` is the alternative: a single step that is
easy to enter by hand, failing with `ReserveStale` (6009).

`klend-repay-wrong-market.recipe.json` is the same failure as a whole recipe, in the form the web stores, ready for the
demo. The web's `rescueRecipe` built it for wallet `2APx2UH73Vnwua5sUpSfrEmGkxE4v33Y5y4GKACTHATf` and obligation
`2WAWpMP739iZuLPAwGqx9mwPCAbDurYMPHuaDj28qnMt`, with the JLP market in the repay's `repay_accounts.lending_market`, and
`parseStored` accepts it. To put it on the web (port 5180 with `npm run dev`):

```bash
curl -sS localhost:5180/api/recipes -H 'content-type: application/json' \
  --data-binary @fixtures/klend-repay-wrong-market.recipe.json          # {"id":"..."}
```

Then open `/r/<id>` and run it. Nothing on the way stops it. The shared run page `/r/:id` does not simulate (the builder
and the fork check on `/kamino` do), and Connect does not simulate a bridge-in before it signs, since the money arrives
after the signature (its Kamino guide, "Bridge-in risk"). So the run reaches Solana, fails there, and ends in
`OPERATION_FAILED` and the Refund. Beforehand, the simulator says `fail`, about 89k CU and 966 bytes. To show it, send
`klend-repay-wrong-market.sim.json` to the web's `/api/simulate`. The obligation is someone else's live position. If it
is closed, `rescueRecipe` can build the same recipe for another position, with only the market in the repay changed.
