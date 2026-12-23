// The first four recipes of the library, which the landing page shows; the rest are in library.ts, out of its first load.

export type VerifiedProgram = {
  name: string;
  programId: string;
  /** What the recipe does, in a few words. */
  what: string;
  /** The instructions of the simulated request, in order. */
  instructions: string[];
  computeUnits: number;
  txBytes: number;
  /** The fixture in /fixtures the figures come from. */
  fixture: string;
  /** The Solana transaction of a run of these instructions on mainnet, with real money. */
  solanaTx?: string;
};

// fixtures/<fixture>.result.json and the tables of fixtures/README.md: each request ran on a fork of mainnet and
// came back "ok". Where a new token comes out, the figures include the 16.5k of opening the intermediary's account of it.
export const VERIFIED: VerifiedProgram[] = [
  {
    name: 'Kamino Lend',
    programId: 'KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD',
    what: 'Repay a USDC debt',
    instructions: ['refresh_reserve ×2', 'refresh_obligation', 'repay_obligation_liquidity_v2'],
    computeUnits: 115_948,
    txBytes: 934,
    fixture: 'klend-repay',
  },
  {
    name: 'Orca Whirlpools',
    programId: 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',
    what: 'Swap USDC to SOL',
    instructions: ['swap_v2'],
    computeUnits: 48_484,
    txBytes: 989,
    fixture: 'orca-whirlpool-swap',
  },
  {
    name: 'Meteora DLMM',
    programId: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo',
    what: 'Swap USDC to SOL',
    instructions: ['swap'],
    computeUnits: 51_701,
    txBytes: 1038,
    fixture: 'meteora-dlmm-swap',
  },
  {
    name: 'Meteora DAMM v2',
    programId: 'cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG',
    what: 'Swap USDC to SOL',
    instructions: ['swap'],
    computeUnits: 31_163,
    txBytes: 872,
    fixture: 'meteora-damm-v2-swap',
  },
];
