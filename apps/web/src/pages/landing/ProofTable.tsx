import { ArrowUpRight, Check } from 'lucide-react';
import { Link } from 'wouter';
import { CU_LIMIT, TX_BYTES_LIMIT } from '../../limits.ts';
import { Tooltip } from '../../ui/Tooltip.tsx';
import { SOLSCAN } from './facts.ts';
import type { VerifiedProgram } from './programs.ts';
import { useDrawOnView } from './useDrawOnView.ts';

// What each recipe took on the fork, against Connect's limits: a table from 960 px, a list under it. The landing page
// draws the first four, /recipes the whole library.

const grouped = new Intl.NumberFormat('en-US');
// ui/Address and ui/TxLink would bring connect.ts and the SDK into the first load, so these pages draw their own
const short = (value: string, chars = 5) => `${value.slice(0, chars)}…${value.slice(-chars)}`;

/** A program ID or a transaction, shortened, in its explorer; the whole value shows on hover and focus. */
export function ExplorerLink({ href, value, explorer, chars }: { href: string; value: string; explorer: string; chars?: number }) {
  return (
    <Tooltip content={<span className="font-mono font-normal break-all">{value}</span>} wide>
      <a href={href} target="_blank" rel="noreferrer" className="link inline-flex items-center gap-1 font-mono text-[0.8125rem] tracking-tight">
        {short(value, chars)}
        <ArrowUpRight className="size-3.5 shrink-0" aria-hidden />
        <span className="sr-only"> on {explorer}, opens in a new tab</span>
      </a>
    </Tooltip>
  );
}

/** A figure against its limit: the numbers, and a bar ruled in quarters. */
function Gauge({ value, max, unit }: { value: number; max: number; unit: string }) {
  const drawing = useDrawOnView<HTMLSpanElement>();
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span className="font-mono text-[0.8125rem] text-text nums">
        {grouped.format(value)} <span className="text-xs text-muted">/ {grouped.format(max)} {unit}</span>
      </span>
      <span ref={drawing} aria-hidden className="relative h-2 border border-text bg-[linear-gradient(90deg,var(--color-border-strong)_1px,transparent_1px)] bg-size-[25%_100%]">
        <span className="gauge-fill absolute inset-y-0 left-0 bg-accent" style={{ width: `${(Math.min(value / max, 1) * 100).toFixed(1)}%` }} />
      </span>
    </div>
  );
}

const Ok = () => (
  <span className="inline-flex items-center gap-1.5 font-mono text-xs whitespace-nowrap text-success">
    <Check className="size-3.5" aria-hidden />
    ran ok
  </span>
);

const Instructions = ({ program }: { program: VerifiedProgram }) => (
  <ul aria-label="Instructions" className="flex flex-col">
    {program.instructions.map(name => (
      <li key={name}>
        <code className="font-mono text-xs leading-relaxed text-text">{name}</code>
      </li>
    ))}
  </ul>
);

type Props = {
  programs: VerifiedProgram[];
  /** The library's rows open in the builder, and say whether the recipe has run on mainnet. */
  library?: boolean;
};

/** What the recipe does; in the library, the link that opens it. */
const What = ({ program, library }: { program: VerifiedProgram; library: boolean }) =>
  library ? (
    <Link href={`/build?recipe=${program.fixture}`} className="link">
      {program.what}
      <span className="sr-only"> on {program.name}</span>
    </Link>
  ) : (
    <>{program.what}</>
  );

const Result = ({ program, library }: { program: VerifiedProgram; library: boolean }) => {
  if (!library) return <Ok />;
  if (program.solanaTx) return <ExplorerLink href={`${SOLSCAN.tx}${program.solanaTx}`} value={program.solanaTx} explorer={SOLSCAN.name} chars={4} />;
  return (
    <span className="text-[0.8125rem] text-muted">
      Not run yet<span className="md:sr-only"> on mainnet</span>
    </span>
  );
};

export function ProofTable({ programs, library = false }: Props) {
  const head = 'pb-2 pr-4 text-left align-bottom font-normal label-caps text-muted';
  return (
    <table className="mt-10 hidden w-full table-fixed border-collapse text-sm md:table">
      <caption className="sr-only">{library ? 'The recipes of the library' : 'Programs run on a fork of mainnet'}</caption>
      <colgroup>
        <col className="w-[18%]" />
        <col className="w-[14%]" />
        <col className="w-[22%]" />
        <col className="w-[17%]" />
        <col className="w-[17%]" />
        <col className="w-[12%]" />
      </colgroup>
      <thead className="border-b-[1.5px] border-text">
        <tr>
          <th scope="col" className={head}>
            Program
          </th>
          <th scope="col" className={head}>
            What it does
          </th>
          <th scope="col" className={head}>
            Instructions
          </th>
          <th scope="col" className={head}>
            Compute units
            <span className="block text-[0.6875rem] tracking-normal normal-case">limit {grouped.format(CU_LIMIT)}</span>
          </th>
          <th scope="col" className={head}>
            Transaction size
            <span className="block text-[0.6875rem] tracking-normal normal-case">limit {grouped.format(TX_BYTES_LIMIT)} bytes</span>
          </th>
          <th scope="col" className={head}>
            {library ? 'On mainnet' : 'Result'}
          </th>
        </tr>
      </thead>
      <tbody>
        {programs.map(program => (
          <tr key={program.programId} className="border-b border-border align-top">
            <th scope="row" className="py-3.5 pr-4 text-left font-normal">
              <span className="block font-semibold text-text">{program.name}</span>
              <ExplorerLink href={`${SOLSCAN.account}${program.programId}`} value={program.programId} explorer={SOLSCAN.name} chars={4} />
            </th>
            <td className="py-3.5 pr-4 text-text">
              <What program={program} library={library} />
            </td>
            <td className="py-3.5 pr-4">
              <Instructions program={program} />
            </td>
            <td className="py-3.5 pr-6">
              <Gauge value={program.computeUnits} max={CU_LIMIT} unit="CU" />
            </td>
            <td className="py-3.5 pr-6">
              <Gauge value={program.txBytes} max={TX_BYTES_LIMIT} unit="B" />
            </td>
            <td className="py-3.5">
              <Result program={program} library={library} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** The same report under 960 px: a program to a block. */
export function ProofList({ programs, library = false }: Props) {
  // the landing page's list has a section heading over it, the library's only the page's own
  const Name = library ? 'h2' : 'h3';
  return (
    <ul className="mt-8 flex flex-col border-t-[1.5px] border-text md:hidden">
      {programs.map(program => (
        <li key={program.programId} className="flex flex-col gap-3 border-b border-border py-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <Name className="text-base font-semibold">{program.name}</Name>
              <p className="text-sm text-muted">
                <What program={program} library={library} />
              </p>
            </div>
            <Result program={program} library={library} />
          </div>
          <p className="flex items-center gap-2 text-sm text-muted">
            Program
            <ExplorerLink href={`${SOLSCAN.account}${program.programId}`} value={program.programId} explorer={SOLSCAN.name} />
          </p>
          <Instructions program={program} />
          <div className="grid grid-cols-2 gap-4">
            <Gauge value={program.computeUnits} max={CU_LIMIT} unit="CU" />
            <Gauge value={program.txBytes} max={TX_BYTES_LIMIT} unit="B" />
          </div>
        </li>
      ))}
    </ul>
  );
}
