// What the landing page claims, kept apart from how it looks so every figure has its source next to it.
import { REPO_URL } from '../../app/brand.tsx';

// The landing page draws before the wallet code loads, so it keeps its own copy of these instead of importing
// connect.ts and the SDK with it.

/** The EVM chains a recipe is paid from, as `CHAINS` in connect.ts, with the icons in public/icons. */
export const SOURCE_CHAINS = [
  { id: 'base', name: 'Base', icon: '/icons/base.svg', explorer: 'Basescan', tx: 'https://basescan.org/tx/' },
  { id: 'arb', name: 'Arbitrum', icon: '/icons/arbitrum.svg', explorer: 'Arbiscan', tx: 'https://arbiscan.io/tx/' },
  { id: 'eth', name: 'Ethereum', icon: '/icons/ethereum.svg', explorer: 'Etherscan', tx: 'https://etherscan.io/tx/' },
] as const;

/** Solana's explorer, as in ui/chains.ts. */
export const SOLSCAN = { name: 'Solscan', tx: 'https://solscan.io/tx/', account: 'https://solscan.io/account/' };

export type ProofRun = {
  /** ISO date of the run, as 2026-11-03. */
  date: string;
  /** What ran, as "Repay of a Kamino debt from Base". */
  what: string;
  /** What was paid and what arrived, as "0.786044 USDC paid, 0.514635 USDC repaid". */
  amounts: string;
  /** The source chain, an id of SOURCE_CHAINS. */
  chain: (typeof SOURCE_CHAINS)[number]['id'];
  /** The deposit on the source chain. */
  evmTx: string;
  /** The transaction that ran the steps on Solana. */
  solanaTx: string;
};

/**
 * Runs on mainnet with real money, with links to their transactions. The block that lists them shows only when this
 * has an entry.
 */
export const PROOF_RUNS: ProofRun[] = [];

export const FIXTURES_URL = `${REPO_URL}/blob/main/fixtures/README.md`;
export { WATCHER_URL } from '../../app/brand.tsx';
