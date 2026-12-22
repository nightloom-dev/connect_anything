import { Link } from 'wouter';
import { usePageTitle } from '../app/title.ts';
import { buttonClass } from '../ui/Button.tsx';
import { ExternalLink } from '../ui/ExternalLink.tsx';
import { FIXTURES_URL } from './landing/facts.ts';
import { VERIFIED } from './landing/programs.ts';
import { ProofList, ProofTable } from './landing/ProofTable.tsx';

/** /recipes: every ready recipe, with what it took on a fork of mainnet and the run on mainnet once there is one. */
export default function Recipes() {
  usePageTitle('Recipes');
  return (
    <div className="flex flex-col">
      <h1 className="text-[1.75rem] leading-[1.1] font-semibold tracking-[-0.025em] sm:text-[2.25rem]">Recipe library</h1>
      <p className="mt-4 max-w-[62ch] text-muted sm:text-base">
        {VERIFIED.length} programs, each with a recipe that takes USDC from an EVM chain and has every account filled in. Pick one to open it in the builder, set your own limits and run it.
      </p>
      <ProofTable programs={VERIFIED} library />
      <ProofList programs={VERIFIED} library />
      <div className="mt-6 flex flex-col gap-4 text-sm text-muted md:flex-row md:items-start md:justify-between md:gap-10">
        <div className="flex max-w-[62ch] flex-col gap-3">
          <p>
            The figures come from a run of each recipe on a fork of mainnet with 1 USDC. What a recipe buys or deposits stays with your intermediary on Solana. The swaps accept any price: before you pay, set the
            minimum you want to get in step 2 of the builder.
          </p>
          <p>
            The Kamino Lend recipe repays the debt of a live position that is not yours. To repay your own, open{' '}
            <Link href="/kamino" className="link">
              Rescue Kamino
            </Link>
            .
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-x-5 gap-y-3">
          <ExternalLink href={FIXTURES_URL} className="link gap-1">
            How these were measured
          </ExternalLink>
          <Link href="/build" className={buttonClass({ variant: 'secondary' })}>
            Build your own
          </Link>
        </div>
      </div>
    </div>
  );
}
