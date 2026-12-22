import { VERIFIED, type VerifiedProgram } from './programs.ts';

/** Every recipe of /recipes, in the order of the builder's examples.ts. The figures are from the same fixtures. */
export const LIBRARY: VerifiedProgram[] = [
  // the run of 2026-11-03, from /kamino: the same four instructions, on a position of our own
  { ...VERIFIED[0], solanaTx: '527YM2v3na5QC3ZiE7vvv8i5L83p2Yp7JZcaCdF1BAbQ272oKnrGqim3HbnTciUggTbE1fV63w9YtRb1mNy3owgC' },
  ...VERIFIED.slice(1),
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
