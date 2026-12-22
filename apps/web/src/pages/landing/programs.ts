// The recipes of the library, with what each took. No imports, so that a test can read it.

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
    // 2026-11-03, from /kamino: the same four instructions, on a position of our own
    solanaTx: '527YM2v3na5QC3ZiE7vvv8i5L83p2Yp7JZcaCdF1BAbQ272oKnrGqim3HbnTciUggTbE1fV63w9YtRb1mNy3owgC',
  },
  {
    name: 'Orca Whirlpools',
    programId: 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',
    what: 'Swap USDC to SOL',
    instructions: ['swap_v2'],
    computeUnits: 46_712,
    txBytes: 989,
    fixture: 'orca-whirlpool-swap',
  },
  {
    name: 'Meteora DLMM',
    programId: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo',
    what: 'Swap USDC to SOL',
    instructions: ['swap'],
    computeUnits: 57_247,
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
  {
    name: 'Kamino Vaults',
    programId: 'KvauGMspG5k6rtzrqqn7WNn3oZdyKqLKwK2XWQ8FLjd',
    what: 'Deposit USDC in Steakhouse USDC',
    instructions: ['deposit'],
    computeUnits: 158_205,
    txBytes: 729,
    fixture: 'kamino-vault-deposit',
  },
  {
    name: 'Jupiter Perps',
    programId: 'PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu',
    what: 'Buy JLP with USDC',
    instructions: ['add_liquidity2'],
    computeUnits: 138_918,
    txBytes: 758,
    fixture: 'jupiter-jlp-buy',
  },
  {
    name: 'Jupiter Lend',
    programId: 'jup3YeL8QhtSx1e253b2FDvsMNC87fDrgQZivbrndc9',
    what: 'Deposit USDC to earn',
    instructions: ['deposit'],
    computeUnits: 76_100,
    txBytes: 995,
    fixture: 'jupiter-lend-deposit',
  },
  {
    name: 'Meteora Vaults',
    programId: '24Uqj9JCLxUeoC3hGfh5W3s9FM9uCHDS2SG3LYwBpyTi',
    what: 'Deposit USDC',
    instructions: ['deposit'],
    computeUnits: 31_915,
    txBytes: 769,
    fixture: 'meteora-vault-deposit',
  },
  {
    name: 'Raydium CLMM',
    programId: 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK',
    what: 'Swap USDC to SOL',
    instructions: ['swap_v2'],
    computeUnits: 62_368,
    txBytes: 1150,
    fixture: 'raydium-clmm-swap',
  },
  {
    name: 'Raydium CPMM',
    programId: 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C',
    what: 'Swap USDC to NEAR',
    instructions: ['swap_base_input'],
    computeUnits: 40_659,
    txBytes: 903,
    fixture: 'raydium-cpmm-swap',
  },
];
