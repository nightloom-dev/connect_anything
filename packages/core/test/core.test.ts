import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { guards } from '@aurora-is-near/intents-connect';
import { prepareSolanaSteps } from '@aurora-is-near/intents-connect-wallet/solana';
import { BorshCoder } from '@coral-xyz/anchor';
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { Keypair, PublicKey, type Connection } from '@solana/web3.js';
import BN from 'bn.js';
import {
  LegacyIdlError,
  argFields,
  buildInstruction,
  listInstructions,
  loadIdl,
  parseIdl,
  resolveAccounts,
  toRecipeCode,
  toSimRequest,
  type AccountHints,
  type AccountInput,
  type FieldType,
  type Idl,
} from '../src/index.ts';
import { flatten } from '../src/idl.ts';
import { assertSameInstruction, recordedInstructions } from './recorded.ts';
import { FARMS, KLEND_IDL as KLEND_REPAY } from '../../../recipes/kamino-rescue/index.ts';

// A converter on the developer's machine must not decide what these tests see.
delete process.env.SIM_URL;

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`fixtures/${name}`, import.meta.url), 'utf8'));

// A recorded getAccountInfo answer, so loadIdl runs its real decoding offline.
const recordedConnection = (name: string) => {
  const { address, data } = fixture(`${name}.idl-account.json`);
  return {
    getAccountInfo: async (key: { toBase58(): string }) => (key.toBase58() === address ? { data: Buffer.from(data, 'base64') } : null),
  } as unknown as Connection;
};
const programIdOf = (name: string): string => fixture(`${name}.idl-account.json`).programId;
const onChainIdl = (name: string) => loadIdl(programIdOf(name), recordedConnection(name));

// klend publishes only legacy IDLs, on chain and in @kamino-finance/klend-sdk 13.0.6. This is a converted copy,
// byte-identical to sava-software/idl-clients@88f5f31 (Apache-2.0), idl-clients-bundle/.../kamino/lend/gen/idl.json.
const KLEND_MODERN: Idl = JSON.parse(readFileSync(new URL('../../../recipes/kamino-rescue/klend.idl.json', import.meta.url), 'utf8'));

const KLEND = 'KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD';
const keyBytes = (key: string) => new PublicKey(key).toBuffer();

async function legacyKlend() {
  const error = await onChainIdl('klend').catch(e => e);
  assert.ok(error instanceof LegacyIdlError);
  return error;
}

test('loadIdl says the on-chain klend IDL is legacy and keeps it for the converter', async () => {
  const error = await legacyKlend();
  assert.match(error.message, /legacy pre-0\.30/);
  assert.match(error.message, /kamino_lending 1\.27\.0/);
  assert.match(error.message, new RegExp(KLEND));
  assert.equal((error.idl as any).metadata.address, KLEND);
});

test('loadIdl reports a program without an IDL account', async () => {
  await assert.rejects(loadIdl(programIdOf('pump_amm'), recordedConnection('klend')), /no Anchor IDL account/);
});

test('parseIdl sends a legacy IDL to POST /idl/convert and surfaces the 400 message', async t => {
  const legacy = (await legacyKlend()).idl as any;
  const received: { url?: string; headers: Record<string, unknown>; body: any }[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    received.push({ url: req.url, headers: req.headers, body });
    res.setHeader('content-type', 'application/json');
    if (!body.metadata?.address) {
      res.statusCode = 400;
      res.end(JSON.stringify({ message: 'Program id missing in `idl.metadata.address` field' }));
    } else {
      res.end(JSON.stringify(KLEND_MODERN));
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const convertUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const converted = await parseIdl(legacy, { convertUrl });
  assert.equal(converted.address, KLEND);
  assert.equal(received[0].url, '/idl/convert');
  assert.equal(received[0].body.name, 'kamino_lending');

  const { metadata, ...withoutProgramId } = legacy;
  await assert.rejects(parseIdl(withoutProgramId, { convertUrl }), /400: Program id missing/);
  assert.equal((await parseIdl(withoutProgramId, { convertUrl, programId: KLEND })).address, KLEND);

  await parseIdl(legacy, { convertUrl: `${convertUrl}/`, headers: { 'x-sim-key': 'secret' } });
  assert.equal(received.at(-1)!.url, '/idl/convert');
  assert.equal(received.at(-1)!.headers['x-sim-key'], 'secret');
  assert.equal(received.at(-1)!.headers['content-type'], 'application/json');

  await assert.rejects(parseIdl(legacy), LegacyIdlError);
  process.env.SIM_URL = convertUrl;
  try {
    assert.equal((await parseIdl(legacy)).address, KLEND);
  } finally {
    delete process.env.SIM_URL;
  }

  const loaded = await loadIdl(KLEND, recordedConnection('klend'), { convertUrl });
  assert.equal(loaded.address, KLEND);
  assert.equal(received.at(-1)!.body.metadata.address, KLEND);
});

test('parseIdl takes a modern IDL as it is, from an object or JSON text, and refuses anything else', async () => {
  assert.equal(await parseIdl(KLEND_MODERN), KLEND_MODERN);
  assert.equal((await parseIdl(JSON.stringify(KLEND_MODERN))).address, KLEND);
  await assert.rejects(parseIdl({ hello: 'world' }), /Not an Anchor IDL/);
  await assert.rejects(parseIdl('[1,2]'), /Not an Anchor IDL/);
});

test('the modern klend fixture matches the on-chain IDL instruction by instruction', async () => {
  const onChain = (await legacyKlend()).idl as any;
  const snake = (name: string) => name.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`);
  const legacyShape = (items: any[]): unknown[] =>
    items.map(a => (a.accounts ? [snake(a.name), legacyShape(a.accounts)] : [snake(a.name), !!a.isMut, !!a.isSigner, !!a.isOptional]));
  const modernShape = (items: any[]): unknown[] =>
    items.map(a => (a.accounts ? [a.name, modernShape(a.accounts)] : [a.name, !!a.writable, !!a.signer, !!a.optional]));

  assert.deepEqual(
    KLEND_MODERN.instructions.map(ix => [ix.name, ix.args.map(a => a.name), modernShape(ix.accounts)]),
    onChain.instructions.map((ix: any) => [snake(ix.name), ix.args.map((a: any) => snake(a.name)), legacyShape(ix.accounts)]),
  );
});

test('modern on-chain IDLs load, and listInstructions counts accounts inside groups', async () => {
  const dlmm = await onChainIdl('meteora_dlmm');
  assert.equal(dlmm.address, programIdOf('meteora_dlmm'));
  // A fork can keep the original's address in its IDL, and instructions must still go to the program that was asked for.
  const anywhere = { getAccountInfo: async () => ({ data: Buffer.from(fixture('pump_amm.idl-account.json').data, 'base64') }) } as unknown as Connection;
  const fork = await loadIdl(KLEND, anywhere);
  assert.equal(fork.address, KLEND);
  const sell = flatten(fork.instructions.find(ix => ix.name === 'sell')!.accounts);
  assert.equal(sell.find(a => a.path === 'program')?.account.address, KLEND);
  assert.ok(!JSON.stringify(fork).includes(programIdOf('pump_amm')), 'nothing of the original program may stay');
  const repay = listInstructions(KLEND_MODERN).find(ix => ix.name === 'repay_obligation_liquidity_v2');
  assert.deepEqual([repay?.args, repay?.accounts], [1, 13]);
});

const ANY_KEY = Keypair.generate().publicKey.toBase58();

// Every kind of value the form schema promises, in an IDL small enough to read.
const ALL_TYPES = {
  address: KLEND,
  metadata: { name: 'all_types', version: '0.0.0', spec: '0.1.0' },
  instructions: [
    {
      name: 'everything',
      discriminator: [1, 2, 3, 4, 5, 6, 7, 8],
      accounts: [],
      args: [
        ...['u8', 'u16', 'u32', 'u64', 'u128', 'i8', 'i16', 'i32', 'i64', 'i128'].map(type => ({ name: `an_${type}`, type })),
        { name: 'flag', type: 'bool' },
        { name: 'key', type: 'pubkey' },
        { name: 'text', type: 'string' },
        { name: 'blob', type: 'bytes' },
        { name: 'none', type: { option: 'u64' } },
        { name: 'some', type: { option: 'i64' } },
        { name: 'list', type: { vec: 'u16' } },
        { name: 'hash', type: { array: ['u8', 4] } },
        { name: 'pair', type: { defined: { name: 'Pair' } } },
        { name: 'alias', type: { defined: { name: 'Alias' } } },
        { name: 'unit_side', type: { defined: { name: 'Side' } } },
        { name: 'named_side', type: { defined: { name: 'Side' } } },
        { name: 'tuple_side', type: { defined: { name: 'Side' } } },
      ],
    },
  ],
  types: [
    { name: 'Pair', type: { kind: 'struct', fields: [{ name: 'a', type: 'u8' }, { name: 'b', type: { vec: { defined: { name: 'Tuple' } } } }] } },
    { name: 'Tuple', type: { kind: 'struct', fields: ['u64', 'bool'] } },
    { name: 'Alias', type: { kind: 'type', alias: 'u32' } },
    {
      name: 'Side',
      type: {
        kind: 'enum',
        variants: [{ name: 'Left' }, { name: 'Up', fields: [{ name: 'by', type: 'u128' }] }, { name: 'Down', fields: ['pubkey', 'u8'] }],
      },
    },
  ],
} as unknown as Idl;

const ALL_VALUES = {
  an_u8: 255,
  an_u16: '65535',
  an_u32: 4294967295,
  an_u64: '18446744073709551615',
  an_u128: '340282366920938463463374607431768211455',
  an_i8: -128,
  an_i16: -32768,
  an_i32: '-2147483648',
  an_i64: '-9223372036854775808',
  an_i128: '-170141183460469231731687303715884105728',
  flag: true,
  key: ANY_KEY,
  text: 'hello',
  blob: 'cafe',
  none: null,
  some: '-5',
  list: [1, 2],
  hash: 'deadbeef',
  pair: { a: 7, b: [{ 0: '9', 1: false }] },
  alias: 12,
  unit_side: 'Left',
  named_side: { Up: { by: '1' } },
  tuple_side: { Down: { 0: ANY_KEY, 1: 3 } },
};

test('the form schema describes every promised type as data', () => {
  const fields = argFields(ALL_TYPES, 'everything');
  const byName = Object.fromEntries(fields.map(f => [f.name, f]));
  assert.deepEqual(
    ['an_u8', 'an_u64', 'an_i128'].map(n => {
      const { kind, big, min, max } = byName[n] as any;
      return [kind, big, min, max];
    }),
    [
      ['int', false, '0', '255'],
      ['int', true, '0', '18446744073709551615'],
      ['int', true, '-170141183460469231731687303715884105728', '170141183460469231731687303715884105727'],
    ],
  );
  assert.deepEqual(['flag', 'key', 'text', 'blob'].map(n => byName[n].kind), ['bool', 'pubkey', 'string', 'bytes']);
  assert.equal((byName.some as any).of.kind, 'int');
  assert.equal((byName.list as any).of.type, 'u16');
  assert.equal((byName.hash as any).len, 4);
  assert.equal((byName.alias as any).type, 'u32');
  assert.deepEqual((byName.pair as any).fields[1].of.fields.map((f: any) => f.name), ['0', '1']);
  assert.deepEqual((byName.unit_side as any).variants.map((v: any) => v.name), ['Left', 'Up', 'Down']);
});

test('every promised type encodes with the exact bytes and decodes through BorshCoder', () => {
  const { data } = buildInstruction(ALL_TYPES, 'everything', ALL_VALUES, []);
  const expected = [
    '0102030405060708',
    'ff',
    'ffff',
    'ffffffff',
    'ffffffffffffffff',
    'ffffffffffffffffffffffffffffffff',
    '80',
    '0080',
    '00000080',
    '0000000000000080',
    '00000000000000000000000000000080',
    '01',
    keyBytes(ANY_KEY).toString('hex'),
    '0500000068656c6c6f',
    '02000000cafe',
    '00',
    '01fbffffffffffffff',
    '0200000001000200',
    'deadbeef',
    '07010000000900000000000000' + '00',
    '0c000000',
    '00',
    '01' + '01000000000000000000000000000000',
    '02' + keyBytes(ANY_KEY).toString('hex') + '03',
  ].join('');
  assert.equal(data.toString('hex'), expected);

  const decoded = new BorshCoder(ALL_TYPES).instruction.decode(data) as { name: string; data: any };
  assert.equal(decoded.name, 'everything');
  assert.ok(new BN('-9223372036854775808').eq(decoded.data.an_i64));
  assert.equal(decoded.data.none, null);
  assert.equal(decoded.data.pair.b[0]['0'].toString(), '9');
  assert.ok('Left' in decoded.data.unit_side);
  assert.equal(decoded.data.named_side.Up.by.toString(), '1');
});

test('bad form values are refused with the path instead of encoding something else', () => {
  const refused = (patch: Record<string, unknown>, message: RegExp) =>
    assert.throws(() => buildInstruction(ALL_TYPES, 'everything', { ...ALL_VALUES, ...patch }, []), message);
  refused({ an_u64: '-1' }, /everything\.an_u64: -1 is out of range/);
  refused({ an_u64: '18446744073709551616' }, /out of range for u64/);
  refused({ an_u64: '' }, /not an integer/);
  refused({ an_u64: 2 ** 60 }, /not an integer/);
  refused({ an_u8: 256 }, /out of range for u8/);
  refused({ flag: 'false' }, /everything\.flag: not a boolean/);
  refused({ key: 'nope' }, /not a public key/);
  refused({ blob: 'abc' }, /not hex or bytes/);
  refused({ hash: 'dead' }, /expected 4 items, got 2/);
  refused({ hash: 'zzzzzzzz' }, /everything\.hash: not hex or bytes/);
  refused({ list: [1, 70000] }, /everything\.list\[1\]: 70000 is out of range/);
  refused({ pair: { a: 1, b: [], c: 2 } }, /unknown field "c"/);
  refused({ unit_side: 'Sideways' }, /not a variant of Side/);
  refused({ tuple_side: { Down: { 0: ANY_KEY } } }, /tuple_side\.Down\.1: missing/);
  refused({ typo: 1 }, /unknown field "typo"/);
  assert.throws(() => buildInstruction(ALL_TYPES, 'nothing', {}, []), /"nothing" is not in the IDL/);
});

test('unsupported IDL types fail on their own instruction with a clear error', () => {
  const idl = {
    ...ALL_TYPES,
    instructions: [
      { name: 'fine', discriminator: [1], accounts: [], args: [{ name: 'a', type: 'u8' }] },
      { name: 'coption', discriminator: [2], accounts: [], args: [{ name: 'a', type: { coption: 'u8' } }] },
      { name: 'recursive', discriminator: [3], accounts: [], args: [{ name: 'a', type: { defined: { name: 'Node' } } }] },
      { name: 'unknown', discriminator: [4], accounts: [], args: [{ name: 'a', type: { defined: { name: 'Gone' } } }] },
      { name: 'wide', discriminator: [5], accounts: [], args: [{ name: 'a', type: 'u256' }] },
    ],
    types: [
      { name: 'Node', type: { kind: 'struct', fields: [{ name: 'next', type: { option: { defined: { name: 'Node' } } } }] } },
      { name: 'Account', type: { kind: 'struct', fields: [{ name: 'a', type: { coption: 'pubkey' } }] } },
    ],
  } as unknown as Idl;
  assert.equal(buildInstruction(idl, 'fine', { a: 1 }, []).data.toString('hex'), '0101');
  assert.throws(() => argFields(idl, 'coption'), /Unsupported IDL type/);
  assert.throws(() => argFields(idl, 'recursive'), /Recursive IDL type Node/);
  assert.throws(() => argFields(idl, 'unknown'), /Type Gone is missing/);
  assert.throws(() => argFields(idl, 'wide'), /Unsupported IDL type "u256"/);
});

test('accounts must be complete, and extra ones are kept as remaining accounts', () => {
  const idl = {
    ...ALL_TYPES,
    instructions: [{ name: 'two', discriminator: [9], args: [], accounts: [{ name: 'a' }, { name: 'group', accounts: [{ name: 'b' }] }] }],
  } as unknown as Idl;
  const account = { pubkey: ANY_KEY, isSigner: false, isWritable: true };
  assert.throws(() => buildInstruction(idl, 'two', {}, [account]), /expected 2 accounts, got 1/);
  assert.throws(() => buildInstruction(idl, 'two', {}, [account, { ...account, pubkey: null }]), /no address for group\.b/);
  assert.equal(buildInstruction(idl, 'two', {}, [account, account, account]).keys.length, 3);
});

// A valid value for any field, at the top of its range so that every byte of it is exercised.
function sample(type: FieldType): unknown {
  switch (type.kind) {
    case 'int':
      return type.max;
    case 'float':
      return 1.5;
    case 'bool':
      return true;
    case 'pubkey':
      return ANY_KEY;
    case 'string':
      return 'text';
    case 'bytes':
      return 'cafe';
    case 'option':
      return sample(type.of);
    case 'vec':
      return [sample(type.of)];
    case 'array':
      return Array.from({ length: type.len }, () => sample(type.of));
    case 'struct':
      return Object.fromEntries(type.fields.map(f => [f.name, sample(f)]));
    case 'enum': {
      const variant = type.variants[type.variants.length - 1];
      return { [variant.name]: sample({ kind: 'struct', fields: variant.fields }) };
    }
  }
}

const OTHER_PROGRAMS = ['pump_amm', 'meteora_dlmm', 'jupiter_v6'];

for (const name of OTHER_PROGRAMS) {
  test(`${name}: every instruction gets a form and its encoding round-trips through the coder`, async () => {
    const idl = await onChainIdl(name);
    const coder = new BorshCoder(idl);
    assert.ok(idl.instructions.length > 10);
    for (const { name: ixName } of listInstructions(idl)) {
      const args = sample({ kind: 'struct', fields: argFields(idl, ixName) }) as Record<string, unknown>;
      // What the form would still ask for gets a filler key, so every instruction goes all the way to bytes.
      const accounts = resolveAccounts(idl, ixName, args, { intermediary: ANY_KEY }).map(a => ({ ...a, pubkey: a.pubkey ?? ANY_KEY }));
      const { data } = buildInstruction(idl, ixName, args, accounts);
      const decoded = coder.instruction.decode(data) as { name: string; data: object };
      assert.equal(decoded.name, ixName);
      assert.equal(coder.instruction.encode(ixName, decoded.data).toString('hex'), data.toString('hex'), ixName);
    }
  });
}

const seedText = (text: string) => ({ kind: 'const', value: [...Buffer.from(text)] });

const REPAY = 'repay_obligation_liquidity_v2';

const namesOf = (idl: Idl, ixName: string) => flatten(idl.instructions.find(ix => ix.name === ixName)!.accounts).map(a => a.path);

// Hints for the named accounts, read from the real transaction. Everything not named here has to be found by the resolver.
const hintsFrom = (idl: Idl, ixName: string, real: { accounts: { pubkey: string }[] }, names: string[]): AccountHints => {
  const order = namesOf(idl, ixName);
  return Object.fromEntries(names.map(name => [name, real.accounts[order.indexOf(name)].pubkey]));
};

const repayCase = (name: string) => {
  const real = recordedInstructions(name).find(ix => ix.programId === KLEND && ix.data.subarray(0, 8).toString('hex') === '74aed54cb435d290')!;
  const owner = real.accounts[0].pubkey;
  const hints = hintsFrom(KLEND_REPAY, REPAY, real, [
    'repay_accounts.lending_market',
    'repay_accounts.repay_reserve',
    'repay_accounts.reserve_liquidity_mint',
    'repay_accounts.reserve_destination_liquidity',
    'repay_accounts.token_program',
  ]);
  const obligation = real.accounts[1].pubkey;
  return { real, owner, obligation, hints };
};

test('klend repay from a real transaction without farms: data, PDA, ATA, order and absent optionals', () => {
  const { real, owner, obligation, hints } = repayCase('klend-repay-plain');
  const args = { liquidity_amount: '491736661' };
  const accounts = resolveAccounts(KLEND_REPAY, REPAY, args, { intermediary: owner, inputs: { obligation } }, { ...hints, reserve_farm_state: null });
  const source = Object.fromEntries(accounts.map(a => [a.name, a.source]));

  assert.deepEqual(source, {
    'repay_accounts.owner': 'auto',
    'repay_accounts.obligation': 'input',
    'repay_accounts.lending_market': 'recipe',
    'repay_accounts.repay_reserve': 'recipe',
    'repay_accounts.reserve_liquidity_mint': 'recipe',
    'repay_accounts.reserve_destination_liquidity': 'recipe',
    'repay_accounts.user_source_liquidity': 'auto',
    'repay_accounts.token_program': 'recipe',
    'repay_accounts.instruction_sysvar_account': 'auto',
    'farms_accounts.obligation_farm_user_state': 'input',
    'farms_accounts.reserve_farm_state': 'recipe',
    lending_market_authority: 'auto',
    farms_program: 'auto',
  });
  const account = (name: string) => accounts.find(a => a.name === name)!;
  assert.equal(account('lending_market_authority').pubkey, '9DrvZvyWh1HuAoZxvYWMvkf2XCzryCpGgHqrMjyDWpmo');
  assert.equal(
    account('repay_accounts.user_source_liquidity').pubkey,
    getAssociatedTokenAddressSync(new PublicKey(hints['repay_accounts.reserve_liquidity_mint']!), new PublicKey(owner), true).toBase58(),
  );
  for (const name of ['farms_accounts.obligation_farm_user_state', 'farms_accounts.reserve_farm_state']) {
    assert.deepEqual([account(name).pubkey, account(name).isWritable], [KLEND, false]);
  }

  assertSameInstruction(buildInstruction(KLEND_REPAY, REPAY, args, accounts), real, [0]); // the owner pays the fee
});

test('klend repay from a real transaction with farms: the farm PDA with its own program and u64::MAX', () => {
  const { real, owner, obligation, hints } = repayCase('klend-repay-farms');
  const accounts = resolveAccounts(KLEND_REPAY, REPAY, { liquidity_amount: '18446744073709551615' }, { intermediary: owner }, {
    ...hints,
    obligation,
    ...hintsFrom(KLEND_REPAY, REPAY, real, ['farms_accounts.reserve_farm_state']),
  });
  const farm = accounts.find(a => a.name === 'farms_accounts.obligation_farm_user_state')!;
  assert.equal(farm.source, 'auto');
  assert.equal(farm.pubkey, '3TCNjCm6vGJxcjzYug1VNXdsFPwJPtHcPh5rLSVfNdXj');
  assert.equal(farm.derived?.program, FARMS);
  assertSameInstruction(buildInstruction(KLEND_REPAY, REPAY, { liquidity_amount: '18446744073709551615' }, accounts), real, [0]); // the owner pays the fee
});

test('what a klend IDL alone can resolve: the signer and the ATA, the rest stays for hints and inputs', () => {
  const owner = Keypair.generate().publicKey.toBase58();
  const accounts = resolveAccounts(KLEND_MODERN, REPAY, { liquidity_amount: '1' }, { intermediary: owner, mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' });
  assert.deepEqual(accounts.filter(a => a.source === 'auto').map(a => a.name), ['repay_accounts.owner', 'repay_accounts.user_source_liquidity']);
  assert.equal(accounts.find(a => a.name === 'lending_market_authority')?.pubkey, null);
  assert.throws(() => buildInstruction(KLEND_MODERN, REPAY, { liquidity_amount: '1' }, accounts), /no address for .*lending_market_authority/);
});

test('refresh_reserve and refresh_obligation resolve and encode as in the real transaction, and pass the SDK', () => {
  const [reserveA, reserveB, obligation, repay] = recordedInstructions('klend-repay-plain').filter(ix => ix.programId === KLEND);
  const owner = repay.accounts[0].pubkey;

  const refreshReserve = (real: typeof reserveA) => {
    const hints = hintsFrom(KLEND_MODERN, 'refresh_reserve', real, ['reserve', 'lending_market', 'scope_prices']);
    const accounts = resolveAccounts(KLEND_MODERN, 'refresh_reserve', {}, { intermediary: owner }, hints);
    assert.deepEqual(accounts.filter(a => a.pubkey === KLEND).map(a => a.name), ['pyth_oracle', 'switchboard_price_oracle', 'switchboard_twap_oracle']);
    const built = buildInstruction(KLEND_MODERN, 'refresh_reserve', {}, accounts);
    assertSameInstruction(built, real);
    return built;
  };
  const built = [refreshReserve(reserveA), refreshReserve(reserveB)];

  const refreshHints = hintsFrom(KLEND_MODERN, 'refresh_obligation', obligation, ['lending_market', 'obligation']);
  const refreshAccounts = resolveAccounts(KLEND_MODERN, 'refresh_obligation', {}, { intermediary: owner }, refreshHints);
  const remaining = obligation.accounts.slice(refreshAccounts.length);
  assert.equal(remaining.length, 2);
  const refresh = buildInstruction(KLEND_MODERN, 'refresh_obligation', {}, [...refreshAccounts, ...remaining]);
  assertSameInstruction(refresh, obligation);
  built.push(refresh);

  const { hints } = repayCase('klend-repay-plain');
  const args = { liquidity_amount: '491736661' };
  const inputs = { obligation: repay.accounts[1].pubkey };
  built.push(buildInstruction(KLEND_REPAY, REPAY, args, resolveAccounts(KLEND_REPAY, REPAY, args, { intermediary: owner, inputs }, { ...hints, reserve_farm_state: null })));

  const { steps } = prepareSolanaSteps(built, { intermediary: owner });
  guards.solanaStepsAreLegal(steps);
  assert.equal(steps.length, 4);
  assert.equal(steps[3].discriminator, repay.data.toString('hex'));
  assert.deepEqual(steps[3].accounts[0], { pubkey: '{INTERMEDIARY}', isSigner: true, isWritable: false });
  assert.ok(!JSON.stringify(steps).includes(owner), 'the intermediary must not stay in the steps');
  assert.ok(steps.flatMap(s => s.accounts).filter(a => a.isSigner).every(a => a.pubkey === '{INTERMEDIARY}'));
});

test('an unmodified on-chain IDL with a real transaction: pump_amm sell, with own-program seeds and ATAs by name', async () => {
  const idl = await onChainIdl('pump_amm');
  const real = recordedInstructions('pump_amm-sell').find(ix => ix.programId === programIdOf('pump_amm'))!;
  const args = { base_amount_in: real.data.readBigUInt64LE(8), min_quote_amount_out: real.data.readBigUInt64LE(16) };
  const hints = hintsFrom(idl, 'sell', real, [
    'global_config',
    'base_mint',
    'quote_mint',
    'pool_base_token_account',
    'pool_quote_token_account',
    'protocol_fee_recipient',
    'base_token_program',
    'quote_token_program',
    'coin_creator_vault_authority', // its seed is pool.coin_creator, a field inside account data
  ]);
  const pool = real.accounts[0].pubkey;
  const accounts = resolveAccounts(idl, 'sell', args, { intermediary: real.accounts[1].pubkey, inputs: { pool } }, hints);
  assert.deepEqual(accounts.filter(a => a.source === 'auto').map(a => a.name), [
    'user',
    'user_base_token_account',
    'user_quote_token_account',
    'protocol_fee_recipient_token_account',
    'system_program',
    'associated_token_program',
    'event_authority',
    'program',
    'coin_creator_vault_ata',
    'fee_config',
    'fee_program',
  ]);
  const remaining = real.accounts.slice(accounts.length);
  assertSameInstruction(buildInstruction(idl, 'sell', args, [...accounts, ...remaining]), real);
});

test('an unmodified on-chain IDL with a real transaction: meteora_dlmm, a negative i64 argument as a seed', async () => {
  const idl = await onChainIdl('meteora_dlmm');
  const real = recordedInstructions('meteora_dlmm-init-bin-array').find(ix => ix.programId === programIdOf('meteora_dlmm'))!;
  const args = { index: '-7' };
  const accounts = resolveAccounts(idl, 'initialize_bin_array', args, { intermediary: real.accounts[2].pubkey, inputs: { lb_pair: real.accounts[0].pubkey } });
  assert.deepEqual(accounts.map(a => a.source), ['input', 'auto', 'auto', 'auto']);
  assert.equal(accounts[1].derived?.seeds.length, 3);
  assertSameInstruction(buildInstruction(idl, 'initialize_bin_array', args, accounts), real, [0]); // rebalance_liquidity writes to lb_pair in the same transaction
  // The seed waits for the argument instead of failing the form.
  assert.equal(resolveAccounts(idl, 'initialize_bin_array', {}, { intermediary: ANY_KEY, inputs: { lb_pair: ANY_KEY } })[1].pubkey, null);
});

test('the resolver keeps the priority order, in any account order and inside groups', () => {
  const other = Keypair.generate().publicKey.toBase58();
  const mint = Keypair.generate().publicKey.toBase58();
  const pda = (text: string) => ({ seeds: [seedText(text)] });
  const idl = {
    address: KLEND,
    metadata: { name: 'order', version: '0.0.0', spec: '0.1.0' },
    instructions: [
      {
        name: 'order',
        discriminator: [1],
        args: [],
        accounts: [
          { name: 'signer_first', signer: true, writable: true, address: other, pda: pda('a') },
          { name: 'address_second', address: other, pda: pda('a') },
          { name: 'user_token_account', pda: pda('b') },
          { name: 'user_source_token', optional: true },
          { name: 'plain_hinted' },
          { name: 'plain_asked' },
          { name: 'plain_open' },
          { name: 'optional_open', optional: true, writable: true },
          { name: 'optional_out', optional: true, writable: true, signer: true },
          { name: 'forward_seed', pda: { seeds: [{ kind: 'account', path: 'plain_hinted' }, { kind: 'account', path: 'group.inner.deep' }] } },
          { name: 'data_seed', pda: { seeds: [{ kind: 'account', path: 'plain_hinted.owner' }] } },
          { name: 'cycle_a', pda: { seeds: [{ kind: 'account', path: 'cycle_b' }] } },
          { name: 'cycle_b', pda: { seeds: [{ kind: 'account', path: 'cycle_a' }] } },
          { name: 'long_seed', pda: { seeds: [{ kind: 'const', value: Array(33).fill(1) }] } },
          {
            name: 'group',
            accounts: [
              { name: 'sibling', pda: pda('c') },
              { name: 'inner', accounts: [{ name: 'deep', pda: { seeds: [{ kind: 'account', path: 'sibling' }, { kind: 'account', path: 'group.sibling' }] } }] },
            ],
          },
        ],
      },
    ],
  } as unknown as Idl;
  const accounts = resolveAccounts(
    idl,
    'order',
    {},
    { intermediary: ANY_KEY, mint, inputs: { plain_asked: other, plain_hinted: mint } },
    { plain_hinted: other, optional_out: null, user_source_token: mint },
  );
  const get = (name: string) => accounts.find(a => a.name === name)!;
  const programPda = (...seeds: (string | Buffer)[]) =>
    PublicKey.findProgramAddressSync(seeds.map(s => (typeof s === 'string' ? Buffer.from(s) : s)), new PublicKey(KLEND))[0].toBase58();
  const sibling = programPda('c');
  const deep = programPda(keyBytes(sibling), keyBytes(sibling));

  assert.deepEqual([get('signer_first').pubkey, get('signer_first').source], [ANY_KEY, 'auto']);
  assert.deepEqual([get('address_second').pubkey, get('address_second').source], [other, 'auto']);
  assert.deepEqual([get('user_token_account').pubkey, get('user_token_account').source], [programPda('b'), 'auto']);
  // A hint corrects the guess from the name.
  assert.deepEqual([get('user_source_token').pubkey, get('user_source_token').source], [mint, 'recipe']);
  assert.deepEqual([get('plain_hinted').pubkey, get('plain_hinted').source], [other, 'recipe']);
  assert.deepEqual([get('plain_asked').pubkey, get('plain_asked').source], [other, 'input']);
  assert.deepEqual([get('plain_open').pubkey, get('plain_open').source], [null, 'input']);
  assert.deepEqual([get('optional_open').pubkey, get('optional_open').isWritable, get('optional_open').source], [KLEND, false, 'input']);
  assert.deepEqual([get('optional_out').pubkey, get('optional_out').isSigner, get('optional_out').source], [KLEND, false, 'recipe']);
  assert.equal(get('group.sibling').pubkey, sibling);
  assert.equal(get('group.inner.deep').pubkey, deep);
  assert.equal(get('forward_seed').pubkey, programPda(keyBytes(other), keyBytes(deep)));
  assert.equal(get('forward_seed').derived?.seeds.length, 2);
  for (const name of ['data_seed', 'cycle_a', 'cycle_b', 'long_seed']) assert.deepEqual([get(name).pubkey, get(name).source], [null, 'input']);

  assert.throws(() => resolveAccounts(idl, 'order', {}, { intermediary: '{INTERMEDIARY}' }), /ctx\.intermediary: not a public key/);
  assert.throws(() => resolveAccounts(idl, 'order', {}, { intermediary: ANY_KEY }, { plain_hinted: 'nope' }), /plain_hinted: not a public key/);
});

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

// The whole Kamino sequence for any intermediary: what is specific to the position comes from the real transaction.
function kaminoSteps(intermediary: string) {
  const [reserveA, reserveB, obligation, repay] = recordedInstructions('klend-repay-plain').filter(ix => ix.programId === KLEND);
  const refreshReserve = (real: typeof reserveA) => {
    const hints = hintsFrom(KLEND_MODERN, 'refresh_reserve', real, ['reserve', 'lending_market', 'scope_prices']);
    return { idl: KLEND_MODERN, ixName: 'refresh_reserve', args: {}, accounts: resolveAccounts(KLEND_MODERN, 'refresh_reserve', {}, { intermediary }, hints) };
  };
  const refreshHints = hintsFrom(KLEND_MODERN, 'refresh_obligation', obligation, ['lending_market', 'obligation']);
  const refreshAccounts = resolveAccounts(KLEND_MODERN, 'refresh_obligation', {}, { intermediary }, refreshHints);
  const { hints } = repayCase('klend-repay-plain');
  const repayAccounts = (amount: string) =>
    resolveAccounts(KLEND_REPAY, REPAY, { liquidity_amount: amount }, { intermediary, inputs: { obligation: repay.accounts[1].pubkey } }, { ...hints, reserve_farm_state: null });
  return {
    refreshes: [
      refreshReserve(reserveA),
      refreshReserve(reserveB),
      { idl: KLEND_MODERN, ixName: 'refresh_obligation', args: {}, accounts: [...refreshAccounts, ...obligation.accounts.slice(refreshAccounts.length)] },
    ],
    repay: (amount: string) => ({ idl: KLEND_REPAY, ixName: REPAY, args: { liquidity_amount: amount }, accounts: repayAccounts(amount) }),
  };
}

test('an account named like an Object property is still an unknown input', () => {
  const idl = {
    address: KLEND,
    metadata: { name: 'names', version: '0.0.0', spec: '0.1.0' },
    instructions: [{ name: 'names', discriminator: [1], args: [], accounts: [{ name: 'constructor' }, { name: 'toString' }] }],
  } as unknown as Idl;
  const accounts = resolveAccounts(idl, 'names', {}, { intermediary: KLEND });
  assert.deepEqual(accounts.map(a => [a.pubkey, a.source]), [[null, 'input'], [null, 'input']]);
});

test('toSimRequest follows the /simulate contract with any key as the intermediary', () => {
  const { refreshes, repay } = kaminoSteps(ANY_KEY);
  const built = [...refreshes, repay('1000000')].map(s => buildInstruction(s.idl, s.ixName, s.args, s.accounts));
  const fund = { mint: USDC, amount: '1000000' };
  const request = toSimRequest(built, { intermediary: ANY_KEY, fund, lookupTables: [KLEND], idls: { [KLEND]: KLEND_MODERN } });

  assert.deepEqual(Object.keys(request).sort(), ['fund', 'idls', 'instructions', 'intermediary', 'lookupTables']);
  assert.deepEqual(request.fund, fund);
  assert.equal(request.instructions.length, 4);
  const last = request.instructions[3];
  assert.deepEqual(Object.keys(last).sort(), ['accounts', 'data', 'programId']);
  assert.equal(last.programId, KLEND);
  assert.equal(Buffer.from(last.data, 'base64').toString('hex'), '74aed54cb435d29040420f0000000000');
  assert.deepEqual(last.accounts[0], { pubkey: ANY_KEY, isSigner: true, isWritable: false });
  built.forEach((ix, index) => {
    assert.deepEqual(request.instructions[index].accounts, ix.keys.map(key => ({ pubkey: key.pubkey.toBase58(), isSigner: key.isSigner, isWritable: key.isWritable })));
  });
  assert.ok(last.accounts.some(a => a.isWritable) && last.accounts.some(a => !a.isSigner && !a.isWritable));
  assert.ok(!JSON.stringify(request).includes('{INTERMEDIARY}'));
  // Optional fields disappear on the wire when they are not given.
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(toSimRequest(built, { intermediary: ANY_KEY, fund })))).sort(), ['fund', 'instructions', 'intermediary']);
});

// Inside the package, so that the code resolves its imports the way a consumer's would.
async function loadRecipe(code: string, t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(fileURLToPath(new URL('.generated-', import.meta.url)));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, 'recipe.ts');
  writeFileSync(file, code);
  return (await import(pathToFileURL(file).href)).recipe;
}

test('toRecipeCode exports a recipe that gives the same steps for another intermediary and amount', async t => {
  const generatedWith = Keypair.generate().publicKey.toBase58();
  const { refreshes, repay } = kaminoSteps(generatedWith);
  const destination = { chain: 'sol' as const, assetId: 'nep141:sol-5ce3bf3a31af18be40ba30f721101b4341690186.omft.near', tokenAddress: USDC };
  const meta = { id: 'kamino-rescue', intent: 'kamino_repay', title: 'Repay "a" Kamino debt', destination, intermediary: generatedWith };
  const code = toRecipeCode([...refreshes, { ...repay('5'), amountArg: 'liquidity_amount' }], meta);

  const recipe = await loadRecipe(code, t);
  assert.deepEqual([recipe.id, recipe.intent, recipe.title, recipe.type, recipe.flow], ['kamino-rescue', 'kamino_repay', 'Repay "a" Kamino debt', 'solana', 'bridge-in']);
  assert.deepEqual(recipe.destination, destination);

  const user = Keypair.generate().publicKey.toBase58();
  const amount = '1234567';
  const actual = recipe.buildSteps({ intermediary: user, userAddress: '0x0', amount });

  const direct = kaminoSteps(user);
  const built = [...direct.refreshes, direct.repay(amount)].map(s => buildInstruction(s.idl, s.ixName, s.args, s.accounts));
  assert.deepEqual(actual, prepareSolanaSteps(built, { intermediary: user }));
  guards.solanaStepsAreLegal(actual.steps);

  const steps = actual.steps;
  assert.equal(steps[3].discriminator, '74aed54cb435d29087d6120000000000');
  assert.equal(steps[3].accounts[0].pubkey, '{INTERMEDIARY}');
  const mint = new PublicKey(steps[3].accounts[4].pubkey);
  assert.equal(steps[3].accounts[6].pubkey, getAssociatedTokenAddressSync(mint, new PublicKey(user), true).toBase58());
  assert.ok(!code.includes(generatedWith), 'nothing of the key used for generation may stay in the code');
  assert.ok(!code.includes(keyBytes(generatedWith).toString('hex')), 'not as bytes either');

  assert.throws(() => recipe.buildSteps({ intermediary: user, userAddress: '0x0', amount: '18446744073709551616' }), /does not fit 8 bytes/);
  assert.throws(() => recipe.buildSteps({ intermediary: user, userAddress: '0x0', amount: '' }), /does not fit/);
  assert.throws(() => toRecipeCode([{ ...repay('5'), amountArg: 'nope' }], meta), /amountArg "nope"/);
  assert.throws(() => toRecipeCode([{ ...repay('5'), accounts: repay('5').accounts.map(a => ({ ...a, pubkey: null })) }], meta), /no address for/);
});

test('toRecipeCode keeps an untrusted IDL name out of the code', () => {
  const idl = {
    address: KLEND,
    metadata: { name: 'x', version: '0', spec: '0.1.0' },
    instructions: [{ name: 'evil\nprocess.exit(1)', discriminator: [1], args: [], accounts: [] }],
  } as unknown as Idl;
  const destination = { chain: 'sol' as const, assetId: 'x' };
  const code = toRecipeCode([{ idl, ixName: 'evil\nprocess.exit(1)', args: {}, accounts: [] }], { id: 'a', intent: 'b', title: '\'; process.exit(1); //', destination, intermediary: ANY_KEY });
  assert.ok(!code.split('\n').some(line => line.trim().startsWith('process.exit')));
  assert.ok(code.includes(`title: ${JSON.stringify("'; process.exit(1); //")}`));
  assert.ok(!code.includes('const le ='), 'helpers the code does not use are left out');
});

const T22 = TOKEN_2022_PROGRAM_ID.toBase58();
const ata = (owner: string, mint: string, program = TOKEN_PROGRAM_ID.toBase58()) =>
  getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(owner), true, new PublicKey(program)).toBase58();
const rowOf = (accounts: ReturnType<typeof resolveAccounts>, name: string) => accounts.find(a => a.name === name)!;

// An instruction small enough to read, for what no recorded transaction shows.
const handIdl = (accounts: unknown[], args: unknown[] = [], types: unknown[] = []) =>
  ({
    address: KLEND,
    metadata: { name: 'hand', version: '0.0.0', spec: '0.1.0' },
    instructions: [{ name: 'ix', discriminator: [1, 2, 3, 4, 5, 6, 7, 8], accounts, args }],
    types,
  }) as unknown as Idl;
const DISCRIMINATOR = '0102030405060708';

test('klend repay from a real Token-2022 transaction: the ATA follows the token program', () => {
  const { real, owner, obligation, hints } = repayCase('klend-repay-token2022');
  assert.equal(hints['repay_accounts.token_program'], T22);
  const args = { liquidity_amount: real.data.readBigUInt64LE(8) };
  const accounts = resolveAccounts(KLEND_REPAY, REPAY, args, { intermediary: owner, inputs: { obligation } }, { ...hints, reserve_farm_state: null });
  const mint = hints['repay_accounts.reserve_liquidity_mint'] as string;
  assert.equal(rowOf(accounts, 'repay_accounts.user_source_liquidity').pubkey, ata(owner, mint, T22));
  assert.notEqual(ata(owner, mint, T22), ata(owner, mint));
  assertSameInstruction(buildInstruction(KLEND_REPAY, REPAY, args, accounts), real, [0]);
});

test('jupiter route from a real transaction: source and destination each take their own side', async () => {
  const idl = await onChainIdl('jupiter_v6');
  const real = recordedInstructions('jupiter_v6-route').find(ix => ix.programId === idl.address)!;
  const names = namesOf(idl, 'route');
  const at = (name: string) => real.accounts[names.indexOf(name)].pubkey;
  const me = at('user_transfer_authority');
  const funded = '9Pq7aLAbhDG2tTnS22cm6kuysZVcZpLFE368HWuypump';
  const destination = at('destination_mint');
  const args = new BorshCoder(idl).instruction.decode(real.data)!.data as Record<string, unknown>;
  const hints = { token_program: at('token_program'), destination_mint: destination, platform_fee_account: null, destination_token_account: null };

  const accounts = resolveAccounts(idl, 'route', args, { intermediary: me, mint: funded }, hints);
  const source = rowOf(accounts, 'user_source_token_account');
  assert.deepEqual([source.pubkey, source.source], [ata(me, funded), 'auto']);
  assert.equal(rowOf(accounts, 'user_destination_token_account').pubkey, at('user_destination_token_account'));
  assert.equal(rowOf(resolveAccounts(idl, 'route', args, { intermediary: me }, hints), 'user_source_token_account').pubkey, null);

  // route names only the classic token program, while the real source is a Token-2022 ATA that nothing in the IDL can
  // show. Replacing the pubkey on the row is how such an answer is corrected.
  const realSource = at('user_source_token_account');
  assert.equal(realSource, ata(me, funded, T22));
  const corrected = accounts.map(row => (row.name === 'user_source_token_account' ? { ...row, pubkey: realSource } : row));
  assertSameInstruction(buildInstruction(idl, 'route', args, [...corrected, ...real.accounts.slice(corrected.length)]), real, [names.indexOf('user_transfer_authority')]); // it pays the fee
});

test('a row whose pubkey was replaced is what the recipe uses, not what it was derived from', async t => {
  const me = Keypair.generate().publicKey.toBase58();
  const user = Keypair.generate().publicKey.toBase58();
  const replacement = Keypair.generate().publicKey.toBase58();
  const idl = handIdl([{ name: 'user', signer: true }, { name: 'user_token_account' }, { name: 'mint' }]);
  const accounts = resolveAccounts(idl, 'ix', {}, { intermediary: me }, { mint: USDC }).map(row => (row.name === 'user_token_account' ? { ...row, pubkey: replacement } : row));
  const code = toRecipeCode([{ idl, ixName: 'ix', args: {}, accounts }], { id: 'a', intent: 'b', title: 'c', destination: { chain: 'sol', assetId: 'x' }, intermediary: me });
  const { steps } = (await loadRecipe(code, t)).buildSteps({ intermediary: user, userAddress: '0x0', amount: '1' });
  assert.equal(steps[0].accounts[1].pubkey, replacement);
});

test('the funded mint goes to the one account that spends it and picks no side', async () => {
  const me = ANY_KEY;
  const open = (accounts: unknown[], name: string, hints: AccountHints = {}) => rowOf(resolveAccounts(handIdl(accounts), 'ix', {}, { intermediary: me, mint: USDC }, hints), name).pubkey;
  const swap = [{ name: 'token_owner_account_a' }, { name: 'token_owner_account_b' }];
  assert.equal(open(swap, 'token_owner_account_a'), null);
  assert.equal(open(swap, 'token_owner_account_b'), null);
  const named = [...swap, { name: 'token_mint_a' }, { name: 'token_mint_b' }];
  assert.equal(open(named, 'token_owner_account_a', { token_mint_a: KLEND }), ata(me, KLEND));
  assert.equal(open(named, 'token_owner_account_b', { token_mint_a: KLEND }), null);

  // An output is not what the intermediary holds, and two spenders cannot both be the funded token.
  assert.equal(open([{ name: 'user_destination_token_account' }], 'user_destination_token_account'), null);
  const two = [{ name: 'user_source_collateral' }, { name: 'user_source_liquidity' }];
  assert.equal(open(two, 'user_source_collateral'), null);
  assert.equal(open(two, 'user_source_liquidity'), null);
  const inOut = [{ name: 'user_token_in' }, { name: 'user_token_out' }];
  assert.equal(open(inOut, 'user_token_in'), ata(me, USDC));
  assert.equal(open(inOut, 'user_token_out'), null);

  const pump = await onChainIdl('pump_amm');
  const deposit = resolveAccounts(pump, 'deposit', {}, { intermediary: me, mint: USDC });
  for (const name of ['user_base_token_account', 'user_quote_token_account', 'user_pool_token_account']) assert.equal(rowOf(deposit, name).pubkey, null, name);
});

test('a swap pays out the mint of the pair that is not the funded one, through its own token program', async () => {
  const me = ANY_KEY;
  const PYUSD = '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo';
  const SOL = 'So11111111111111111111111111111111111111112';
  const dlmm = await onChainIdl('meteora_dlmm');
  const sides = { token_x_mint: SOL, token_y_mint: USDC, token_x_program: TOKEN_PROGRAM_ID.toBase58(), token_y_program: TOKEN_PROGRAM_ID.toBase58() };
  const swap = resolveAccounts(dlmm, 'swap', {}, { intermediary: me, mint: USDC }, sides);
  assert.equal(rowOf(swap, 'user_token_in').pubkey, ata(me, USDC));
  assert.deepEqual([rowOf(swap, 'user_token_out').pubkey, rowOf(swap, 'user_token_out').source], [ata(me, SOL), 'auto']);
  // a funded mint that is neither of the pair says nothing about the output
  assert.equal(rowOf(resolveAccounts(dlmm, 'swap', {}, { intermediary: me, mint: PYUSD }, sides), 'user_token_out').pubkey, null);

  // DAMM v2 names them input_token_account and output_token_account, with a token program for each side
  const damm = handIdl([
    { name: 'input_token_account' },
    { name: 'output_token_account' },
    { name: 'token_a_mint' },
    { name: 'token_b_mint' },
    { name: 'payer', signer: true },
    { name: 'token_a_program' },
    { name: 'token_b_program' },
  ]);
  const hints = { token_a_mint: PYUSD, token_b_mint: USDC, token_a_program: T22, token_b_program: TOKEN_PROGRAM_ID.toBase58() };
  const cp = resolveAccounts(damm, 'ix', {}, { intermediary: me, mint: USDC }, hints);
  assert.equal(rowOf(cp, 'input_token_account').pubkey, ata(me, USDC));
  assert.equal(rowOf(cp, 'output_token_account').pubkey, ata(me, PYUSD, T22));
});

test('a mint or token program on the other side, or in another group, is not the one of this account', async () => {
  const me = ANY_KEY;
  const PYUSD = '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo';
  const combined = resolveAccounts(KLEND_MODERN, 'repay_and_withdraw_and_redeem', {}, { intermediary: me, mint: USDC }, {
    'repay_accounts.reserve_liquidity_mint': PYUSD,
    'repay_accounts.token_program': T22,
    'withdraw_accounts.reserve_liquidity_mint': USDC,
    'withdraw_accounts.liquidity_token_program': TOKEN_PROGRAM_ID.toBase58(),
  });
  assert.equal(rowOf(combined, 'repay_accounts.user_source_liquidity').pubkey, ata(me, PYUSD, T22));
  assert.equal(rowOf(combined, 'withdraw_accounts.user_destination_liquidity').pubkey, ata(me, USDC));

  const jupiter = await onChainIdl('jupiter_v6');
  const route = resolveAccounts(jupiter, 'route_v2', {}, { intermediary: me }, { source_mint: PYUSD, destination_mint: USDC, source_token_program: T22, destination_token_program: TOKEN_PROGRAM_ID.toBase58() });
  assert.equal(rowOf(route, 'user_source_token_account').pubkey, ata(me, PYUSD, T22));
  assert.equal(rowOf(route, 'user_destination_token_account').pubkey, ata(me, USDC));

  // A mint_authority is not a mint: `mint` stays the only sibling and is used.
  const authority = resolveAccounts(handIdl([{ name: 'user_ata' }, { name: 'mint' }, { name: 'mint_authority' }, { name: 'pool_authority_mint_account' }]), 'ix', {}, { intermediary: me, mint: KLEND }, { mint: USDC });
  assert.equal(rowOf(authority, 'user_ata').pubkey, ata(me, USDC));
});

test('with several token programs the rule answers only when it can tell which one', async () => {
  const me = ANY_KEY;
  const PYUSD = '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo';
  const dlmm = await onChainIdl('meteora_dlmm');
  const noMints = resolveAccounts(dlmm, 'swap2', {}, { intermediary: me, mint: PYUSD });
  assert.deepEqual([rowOf(noMints, 'user_token_in').pubkey, rowOf(noMints, 'user_token_in').source], [null, 'input']);

  // The funded mint being token_x_mint is what says token_x_program.
  const sides = { token_x_mint: PYUSD, token_y_mint: USDC, token_x_program: T22, token_y_program: TOKEN_PROGRAM_ID.toBase58() };
  assert.equal(rowOf(resolveAccounts(dlmm, 'swap2', {}, { intermediary: me, mint: PYUSD }, sides), 'user_token_in').pubkey, ata(me, PYUSD, T22));
  assert.equal(rowOf(resolveAccounts(dlmm, 'swap2', {}, { intermediary: me, mint: USDC }, sides), 'user_token_in').pubkey, ata(me, USDC));

  const programs = [{ name: 'user_token_account' }, { name: 'liquidity_token_program' }, { name: 'collateral_token_program' }];
  assert.equal(rowOf(resolveAccounts(handIdl(programs), 'ix', {}, { intermediary: me, mint: USDC }), 'user_token_account').pubkey, null);
  // A metadata program holds no tokens, so it leaves the token program alone.
  const metadata = [{ name: 'user_token_account' }, { name: 'token_program', address: T22 }, { name: 'token_metadata_program' }];
  assert.equal(rowOf(resolveAccounts(handIdl(metadata), 'ix', {}, { intermediary: me, mint: USDC }), 'user_token_account').pubkey, ata(me, USDC, T22));
});

test('the name rule claims token accounts of whoever signs, and nothing else', async () => {
  const me = ANY_KEY;
  const claimed = (name: string, others: unknown[] = []) => {
    return rowOf(resolveAccounts(handIdl([{ name }, ...others]), 'ix', {}, { intermediary: me, mint: USDC }, { mint: USDC }), name).pubkey;
  };
  for (const name of [
    'user_token_account',
    'user_token',
    'user_ata',
    'user_source_token',
    'user_source_token_account',
    'user_in_ata',
    'user_token_in',
    'owner_token_account',
    'owner_ata',
    'funder_token_account',
    'payer_token_account',
    'payer_token_ta',
    'signer_token_account',
    'token_owner_account',
    'user_source_liquidity',
    'user_source_collateral_ta',
    'user_collateral',
  ]) {
    assert.equal(claimed(name), ata(me, USDC), name);
  }
  for (const name of [
    'payer_token_mint',
    'user_token_program',
    'owner_token_record',
    'user_collateral_state',
    'authority_token_metadata',
    'wallet_token_config',
    'user_in_flight_state',
    'owner_tokens_locked',
    'user_vault_receipt_token_account',
    'user_token_vault',
    'pool_token_account',
  ]) {
    assert.equal(claimed(name, [{ name: 'mint' }]), null, name);
  }
  assert.equal(claimed('user_pool_token_account'), null);

  // The holder is named and does not sign: its token account is not the intermediary's.
  assert.equal(claimed('user_token_account', [{ name: 'user' }]), null);
  assert.equal(claimed('user_token_account', [{ name: 'user', signer: true }]), ata(me, USDC));

  const dlmm = await onChainIdl('meteora_dlmm');
  const hint = Keypair.generate().publicKey.toBase58();
  const operator = resolveAccounts(dlmm, 'initialize_position_by_operator', {}, { intermediary: me, mint: USDC }, { owner_token_x: hint });
  assert.deepEqual([rowOf(operator, 'owner_token_x').pubkey, rowOf(operator, 'owner_token_x').source], [hint, 'recipe']);
});

test('seeds the IDL states and that are still open leave the account open', async () => {
  const idl = handIdl([{ name: 'user_ata', pda: { seeds: [{ kind: 'account', path: 'mint' }] } }, { name: 'mint' }]);
  const open = rowOf(resolveAccounts(idl, 'ix', {}, { intermediary: ANY_KEY, mint: USDC }), 'user_ata');
  assert.deepEqual([open.pubkey, open.source], [null, 'input']);
  const pump = await onChainIdl('pump_amm');
  const claim = resolveAccounts(pump, 'claim_cashback', {}, { intermediary: ANY_KEY, mint: USDC });
  assert.equal(rowOf(claim, 'user_wsol_token_account').pubkey, null);
});

test('a half-typed account input counts as not filled in, while a bad hint is still an error', () => {
  const idl = handIdl([{ name: 'pool' }, { name: 'optional_pool', optional: true }]);
  const accounts = resolveAccounts(idl, 'ix', {}, { intermediary: ANY_KEY, inputs: { pool: 'abc', optional_pool: '' } });
  assert.deepEqual([accounts[0].pubkey, accounts[0].source], [null, 'input']);
  assert.equal(accounts[1].pubkey, KLEND);
  assert.throws(() => resolveAccounts(idl, 'ix', {}, { intermediary: ANY_KEY }, { pool: 'abc' }), /pool: not a public key/);
});

test('the program account of an event CPI is the program itself, unless told otherwise', async () => {
  const dlmm = await onChainIdl('meteora_dlmm');
  const swap = rowOf(resolveAccounts(dlmm, 'swap2', {}, { intermediary: ANY_KEY }), 'program');
  assert.deepEqual([swap.pubkey, swap.source], [dlmm.address, 'auto']);
  const other = Keypair.generate().publicKey.toBase58();
  assert.equal(rowOf(resolveAccounts(dlmm, 'swap2', {}, { intermediary: ANY_KEY }, { program: other }), 'program').pubkey, other);
  const plain = rowOf(resolveAccounts(handIdl([{ name: 'program' }]), 'ix', {}, { intermediary: ANY_KEY }), 'program');
  assert.deepEqual([plain.pubkey, plain.source], [null, 'input']);
});

test('every kind of argument seed gives the bytes the program feeds its seeds', () => {
  const seeded = (name: string, path: string) => ({ name, pda: { seeds: [{ kind: 'arg', path }] } });
  const idl = handIdl(
    [seeded('by_text', 'text'), seeded('by_key', 'key'), seeded('by_blob', 'blob'), seeded('by_hash', 'hash'), seeded('by_field', 'pair.deep'), seeded('by_u16', 'small'), seeded('by_list', 'list')],
    [
      { name: 'text', type: 'string' },
      { name: 'key', type: 'pubkey' },
      { name: 'blob', type: 'bytes' },
      { name: 'hash', type: { array: ['u8', 4] } },
      { name: 'pair', type: { defined: { name: 'Pair' } } },
      { name: 'small', type: 'u16' },
      { name: 'list', type: { vec: 'u8' } },
    ],
    [{ name: 'Pair', type: { kind: 'struct', fields: [{ name: 'deep', type: 'u64' }] } }],
  );
  const args = { text: 'hello', key: ANY_KEY, blob: 'cafe', hash: 'deadbeef', pair: { deep: '258' }, small: 4660, list: [1, 2] };
  const accounts = resolveAccounts(idl, 'ix', args, { intermediary: ANY_KEY });
  const pda = (seed: Buffer) => PublicKey.findProgramAddressSync([seed], new PublicKey(KLEND))[0].toBase58();
  assert.deepEqual(Object.fromEntries(accounts.map(a => [a.name, a.pubkey])), {
    by_text: pda(Buffer.from('hello')),
    by_key: pda(keyBytes(ANY_KEY)),
    by_blob: pda(Buffer.from('cafe', 'hex')),
    by_hash: pda(Buffer.from('deadbeef', 'hex')),
    by_field: pda(Buffer.from('0201000000000000', 'hex')),
    by_u16: pda(Buffer.from('3412', 'hex')),
    by_list: null, // not a supported seed: none of the 35 IDLs surveyed seeds with a Vec
  });
});

test('a struct with no fields takes no bytes and costs the rest of the arguments none', () => {
  const empty = { defined: { name: 'Empty' } };
  const types = [
    { name: 'Empty', type: { kind: 'struct' } },
    { name: 'NoFields', type: { kind: 'struct', fields: [] } },
    { name: 'Tail', type: { kind: 'struct', fields: [{ name: 'a', type: 'u8' }, { name: 'e', type: { defined: { name: 'NoFields' } } }] } },
  ];
  const encoded = (args: unknown[], values: Record<string, unknown>) => buildInstruction(handIdl([], args, types), 'ix', values, []).data.toString('hex');
  assert.equal(encoded([{ name: 'a', type: 'u64' }, { name: 'e', type: empty }], { a: '258', e: {} }), `${DISCRIMINATOR}0201000000000000`);
  assert.equal(encoded([{ name: 'o', type: { option: empty } }], { o: {} }), `${DISCRIMINATOR}01`);
  assert.equal(encoded([{ name: 'a', type: 'u8' }, { name: 'o', type: { option: empty } }], { a: 9, o: {} }), `${DISCRIMINATOR}0901`);
  assert.equal(encoded([{ name: 'v', type: { vec: { defined: { name: 'Tail' } } } }], { v: [{ a: 1, e: {} }, { a: 2, e: {} }] }), `${DISCRIMINATOR}020000000102`);
  assert.equal(encoded([{ name: 'e', type: empty }], { e: {} }), DISCRIMINATOR);
  assert.equal(encoded([{ name: 'e', type: empty }, { name: 'a', type: 'u8' }], { e: {}, a: 7 }), `${DISCRIMINATOR}07`);
});

test('floats stay inside their type and are written as decimal text', () => {
  const idl = handIdl([], [{ name: 'single', type: 'f32' }, { name: 'double', type: 'f64' }]);
  const encoded = (values: Record<string, unknown>) => buildInstruction(idl, 'ix', values, []).data.toString('hex');
  assert.equal(encoded({ single: '1.5', double: 2.5 }), `${DISCRIMINATOR}0000c03f0000000000000440`);
  assert.equal(encoded({ single: 1e38, double: '1e39' }).length, (8 + 4 + 8) * 2);
  assert.throws(() => encoded({ single: 1e39, double: 0 }), /ix\.single: 1e\+39 is out of range for f32/);
  assert.throws(() => encoded({ single: '-1e39', double: 0 }), /out of range for f32/);
  assert.throws(() => encoded({ single: '0x10', double: 0 }), /ix\.single: not a number: 0x10/);
  assert.throws(() => encoded({ single: 1, double: '' }), /ix\.double: not a number/);
});

test('a small IDL cannot make the form schema explode', () => {
  const depth = 16;
  const type = (level: number) => (level === depth ? 'u8' : { defined: { name: `T${level}` } });
  const types = Array.from({ length: depth }, (_, level) => ({
    name: `T${level}`,
    type: { kind: 'struct', fields: [{ name: 'a', type: type(level + 1) }, { name: 'b', type: type(level + 1) }] },
  }));
  const fields = (...levels: number[]) => argFields(handIdl([], levels.map((level, i) => ({ name: `x${i}`, type: type(level) })), types), 'ix');
  assert.throws(() => fields(0), /IDL type expands past 10000 fields/);
  assert.equal(fields(4).length, 1); // 8191 nodes
  assert.throws(() => fields(4, 4), /IDL type expands past 10000 fields/); // the limit is for the whole instruction
});

test('arguments over the coder buffer are refused with the instruction name', () => {
  const idl = handIdl([], [{ name: 'blob', type: 'bytes' }]);
  assert.equal(buildInstruction(idl, 'ix', { blob: Buffer.alloc(990) }, []).data.length, 8 + 4 + 990);
  assert.throws(() => buildInstruction(idl, 'ix', { blob: Buffer.alloc(1200) }, []), /ix: arguments exceed the 1000 bytes/);
  const list = handIdl([], [{ name: 'list', type: { vec: 'u64' } }]);
  assert.throws(() => buildInstruction(list, 'ix', { list: Array(200).fill('1') }, []), /ix: arguments exceed the 1000 bytes/);
});

test('a field named like an Object property is missing when it was not given', () => {
  const idl = handIdl([], [{ name: 'constructor', type: { option: 'u8' } }]);
  assert.equal(buildInstruction(idl, 'ix', {}, []).data.toString('hex'), `${DISCRIMINATOR}00`);
  assert.throws(() => buildInstruction(handIdl([], [{ name: 'toString', type: 'u8' }]), 'ix', {}, []), /ix\.toString: missing/);
});

test('a program id replaces the old one wherever the IDL says it, and only when given', async () => {
  const ORIGINAL = Keypair.generate().publicKey.toBase58();
  const bytes = [...keyBytes(ORIGINAL)];
  const idl = {
    ...handIdl([
      { name: 'program', address: ORIGINAL },
      { name: 'system_program', address: '11111111111111111111111111111111' },
      { name: 'own_seed', pda: { seeds: [{ kind: 'const', value: bytes }] } },
      { name: 'own_program', pda: { seeds: [seedText('a')], program: { kind: 'const', value: bytes } } },
    ]),
    address: ORIGINAL,
  };
  assert.equal(await parseIdl(idl), idl);
  assert.equal(await parseIdl(idl, { programId: ORIGINAL }), idl);

  const fork = await parseIdl(idl, { programId: KLEND });
  assert.equal(fork.address, KLEND);
  const accounts = resolveAccounts(fork, 'ix', {}, { intermediary: ANY_KEY });
  const pda = (seed: Buffer) => PublicKey.findProgramAddressSync([seed], new PublicKey(KLEND))[0].toBase58();
  assert.deepEqual(accounts.map(a => a.pubkey), [KLEND, '11111111111111111111111111111111', pda(keyBytes(KLEND)), pda(Buffer.from('a'))]);
  assert.equal(buildInstruction(fork, 'ix', {}, accounts).programId.toBase58(), KLEND);
  assert.equal((await parseIdl({ ...idl, address: 'not-a-key' }, { programId: KLEND })).address, KLEND);
});

test('the recipe follows the intermediary into instruction data, directly and through what derives from it', async t => {
  const pump = await onChainIdl('pump_amm');
  const author = Keypair.generate().publicKey.toBase58();
  const user = Keypair.generate().publicKey.toBase58();
  const meta = { id: 'a', intent: 'b', title: 'c', destination: { chain: 'sol' as const, assetId: 'x' }, intermediary: author };
  const run = async (idl: Idl, ixName: string, argsFor: (key: string) => Record<string, unknown>, hints: AccountHints) => {
    const accounts = resolveAccounts(idl, ixName, argsFor(author), { intermediary: author }, hints);
    const code = toRecipeCode([{ idl, ixName, args: argsFor(author), accounts }], meta);
    assert.ok(!code.includes(keyBytes(author).toString('hex')), 'the generation key must not stay in the code as bytes');
    const actual = (await loadRecipe(code, t)).buildSteps({ intermediary: user, userAddress: '0x0', amount: '1' });
    const direct = buildInstruction(idl, ixName, argsFor(user), resolveAccounts(idl, ixName, argsFor(user), { intermediary: user }, hints));
    assert.deepEqual(actual, prepareSolanaSteps([direct], { intermediary: user }));
    return actual.steps[0].discriminator as string;
  };

  const create = (key: string) => ({ index: 0, base_amount_in: '1', quote_amount_in: '2', coin_creator: key, is_mayhem_mode: false, is_cashback_coin: { 0: false } });
  const classic = TOKEN_PROGRAM_ID.toBase58();
  const data = await run(pump, 'create_pool', create, { global_config: KLEND, base_mint: KLEND, quote_mint: USDC, base_token_program: classic, quote_token_program: classic });
  assert.ok(data.includes(keyBytes(user).toString('hex')));

  // The address of the intermediary's PDA as an argument, around the intermediary itself, with bytes on both sides.
  const ledgerOf = (key: string) => PublicKey.findProgramAddressSync([keyBytes(key)], new PublicKey(KLEND))[0].toBase58();
  const withdraw = handIdl([{ name: 'user', signer: true }, { name: 'ledger', pda: { seeds: [{ kind: 'account', path: 'user' }] } }], [
    { name: 'before', type: 'u8' },
    { name: 'recipient', type: 'pubkey' },
    { name: 'middle', type: 'u16' },
    { name: 'ledger_copy', type: 'pubkey' },
    { name: 'recipient_again', type: 'pubkey' },
    { name: 'after', type: 'u8' },
  ]);
  await run(withdraw, 'ix', key => ({ before: 1, recipient: key, middle: 515, ledger_copy: ledgerOf(key), recipient_again: key, after: 4 }), {});

  // What one step derives can be an argument of another that does not list the account.
  const open = handIdl([{ name: 'user', signer: true }, { name: 'ledger', pda: { seeds: [{ kind: 'account', path: 'user' }] } }]);
  const pay = handIdl([{ name: 'user', signer: true }], [{ name: 'target', type: 'pubkey' }]);
  const steps = [
    { idl: open, ixName: 'ix', args: {}, accounts: resolveAccounts(open, 'ix', {}, { intermediary: author }) },
    { idl: pay, ixName: 'ix', args: { target: ledgerOf(author) }, accounts: resolveAccounts(pay, 'ix', {}, { intermediary: author }) },
  ];
  const across = (await loadRecipe(toRecipeCode(steps, meta), t)).buildSteps({ intermediary: user, userAddress: '0x0', amount: '1' });
  assert.equal(across.steps[1].discriminator, `${DISCRIMINATOR}${keyBytes(ledgerOf(user)).toString('hex')}`);
});

test('the recipe writes the amount at its real offset among other arguments', async t => {
  const idl = await onChainIdl('pump_amm');
  const real = recordedInstructions('pump_amm-sell').find(ix => ix.programId === programIdOf('pump_amm'))!;
  const args = { base_amount_in: real.data.readBigUInt64LE(8).toString(), min_quote_amount_out: real.data.readBigUInt64LE(16).toString() };
  const owner = real.accounts[1].pubkey;
  const accounts = real.accounts.map((a, i) => ({ ...a, name: `account_${i}` }));
  const meta = { id: 'a', intent: 'b', title: 'c', destination: { chain: 'sol' as const, assetId: 'x' }, intermediary: owner };
  for (const amountArg of ['base_amount_in', 'min_quote_amount_out'] as const) {
    const code = toRecipeCode([{ idl, ixName: 'sell', args: { ...args, [amountArg]: '5' }, accounts, amountArg }], meta);
    const { steps } = (await loadRecipe(code, t)).buildSteps({ intermediary: owner, userAddress: '0x0', amount: args[amountArg] });
    assert.equal(steps[0].discriminator, real.data.toString('hex'), amountArg);
  }
});

test('the recipe carries lookup tables and flow, and asks only for what it uses', async t => {
  const table = Keypair.generate().publicKey.toBase58();
  const { refreshes } = kaminoSteps(ANY_KEY);
  const destination = { chain: 'sol' as const, assetId: 'x' };
  const code = toRecipeCode(refreshes, { id: 'a', intent: 'b', title: 'c', destination, intermediary: ANY_KEY, flow: 'steps-only', lookupTables: [table] });
  const recipe = await loadRecipe(code, t);
  assert.equal(recipe.flow, 'steps-only');
  const prepared = recipe.buildSteps({ intermediary: ANY_KEY, userAddress: '0x0', amount: '1' });
  assert.deepEqual(prepared.addressLookupTables, [table]);
  assert.match(code, /buildSteps: \({ intermediary }\) =>/);
});

test('toRecipeCode refuses a recipe that could only fail later', () => {
  const author = Keypair.generate().publicKey.toBase58();
  const destination = { chain: 'sol' as const, assetId: 'x' };
  const meta = { id: 'a', intent: 'b', title: 'c', destination, intermediary: author };
  assert.throws(() => toRecipeCode([], meta), /at least one step/);

  const { repay } = kaminoSteps(author);
  const step = repay('5');
  assert.throws(() => toRecipeCode([step], { ...meta, intermediary: ANY_KEY }), /repay_accounts\.owner signs but is not the intermediary/);
  const stranger = { pubkey: ANY_KEY, isSigner: true, isWritable: false };
  assert.throws(() => toRecipeCode([{ ...step, accounts: [...step.accounts, stranger] }], meta), /remaining_13 signs but is not the intermediary/);

  // The address it seeds could not follow an amount that is only known when the recipe runs.
  const idl = handIdl([{ name: 'ticket', pda: { seeds: [{ kind: 'arg', path: 'amount' }] } }], [{ name: 'amount', type: 'u64' }]);
  const accounts = resolveAccounts(idl, 'ix', { amount: '5' }, { intermediary: author });
  assert.throws(() => toRecipeCode([{ idl, ixName: 'ix', args: { amount: '5' }, accounts, amountArg: 'amount' }], meta), /amountArg "amount" also seeds an account/);
});

test('test/recipe.sample.ts is the generated code, so that tsc --noEmit type-checks what consumers will get', () => {
  const { owner } = repayCase('klend-repay-plain');
  const { refreshes, repay } = kaminoSteps(owner);
  const destination = { chain: 'sol' as const, assetId: 'nep141:sol-5ce3bf3a31af18be40ba30f721101b4341690186.omft.near', tokenAddress: USDC };
  const code = toRecipeCode([...refreshes, { ...repay('5'), amountArg: 'liquidity_amount' }], { id: 'sample', intent: 'sample', title: 'Sample', destination, intermediary: owner });
  const file = new URL('recipe.sample.ts', import.meta.url);
  if (process.env.UPDATE_SAMPLE) writeFileSync(file, code);
  assert.equal(readFileSync(file, 'utf8'), code, 'run with UPDATE_SAMPLE=1 and check that npm run typecheck still passes');
});

test('npm test also runs the tests next to the sources', () => {
  const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.match(scripts.test, /\{src,test\}\/\*\*\/\*\.test\.ts/);
});

test('an instruction marked omit_unset_optional leaves its trailing unset optional accounts out, unmarked ones keep the program id', () => {
  const plain = handIdl([
    { name: 'target', writable: true },
    { name: 'extra', optional: true, writable: true },
    { name: 'payer', optional: true, signer: true, writable: true },
  ]);
  const idl = { ...plain, instructions: [{ ...plain.instructions[0], omit_unset_optional: true }] } as unknown as Idl;
  const other = Keypair.generate().publicKey.toBase58();
  const resolved = (of: Idl, hints: AccountHints) => resolveAccounts(of, 'ix', {}, { intermediary: ANY_KEY, inputs: { target: other, extra: other, payer: ANY_KEY } }, hints);
  const keys = (of: Idl, hints: AccountHints, remaining: AccountInput[] = []) =>
    buildInstruction(of, 'ix', {}, [...resolved(of, hints), ...remaining]).keys.map(k => [k.pubkey.toBase58(), k.isSigner, k.isWritable]);
  const [target, extra, payer] = [
    [other, false, true],
    [other, false, true],
    [ANY_KEY, true, true],
  ];

  assert.deepEqual(keys(idl, {}), [target, extra, payer], 'all set');
  assert.deepEqual(keys(idl, { payer: null }), [target, extra], 'the trailing unset one is left out');
  assert.deepEqual(keys(idl, { extra: null, payer: null }), [target], 'and so is a trailing run of them');
  const bare = (pubkey: string | null) => ({ pubkey, isSigner: false, isWritable: false });
  assert.deepEqual(buildInstruction(idl, 'ix', {}, [bare(other), bare(null), bare(null)]).keys.length, 1, 'no address counts as unset');

  assert.throws(() => keys(idl, { extra: null }), /^Error: ix: extra is left out but payer after it is not, and this program reads accounts by position: set extra too$/);
  assert.throws(() => keys(idl, { payer: null }, [bare(other)]), /ix: payer is left out but remaining account 0 after it is not/);

  assert.deepEqual(keys(plain, { extra: null }), [target, [KLEND, false, false], payer], 'unmarked: the program id stands in, as before');
  assert.throws(() => buildInstruction(plain, 'ix', {}, [bare(other), bare(null), bare(null)]), /ix: no address for extra, payer/);

  const meta = { id: 'a', intent: 'b', title: 'c', destination: { chain: 'sol' as const, assetId: 'x' }, intermediary: ANY_KEY };
  const code = toRecipeCode([{ idl, ixName: 'ix', args: {}, accounts: resolved(idl, { payer: null }) }], meta);
  assert.deepEqual(code.match(/^ +account\(.*$/gm)?.map(line => line.trim()), [`account(${JSON.stringify(other)}, false, true), // target`, `account(${JSON.stringify(other)}, false, true), // extra`]);
});

test('in an instruction marked omit_unset_optional, only a hint or input sets an optional account', () => {
  const plain = handIdl([
    { name: 'target', writable: true },
    { name: 'payer', optional: true, signer: true, writable: true },
    { name: 'fixed', optional: true, address: KLEND },
  ]);
  const idl = { ...plain, instructions: [{ ...plain.instructions[0], omit_unset_optional: true }] } as unknown as Idl;
  const other = Keypair.generate().publicKey.toBase58();
  const rows = (of: Idl, inputs: Record<string, string> = {}, hints: AccountHints = {}) =>
    resolveAccounts(of, 'ix', {}, { intermediary: ANY_KEY, inputs: { target: other, ...inputs } }, hints).map(row => [row.pubkey, row.isSigner, row.source]);

  assert.deepEqual(rows(plain), [[other, false, 'input'], [ANY_KEY, true, 'auto'], [KLEND, false, 'auto']], 'unmarked: filled as before');
  assert.deepEqual(rows(idl), [[other, false, 'input'], [KLEND, false, 'input'], [KLEND, false, 'input']], 'marked: left unset');
  assert.deepEqual(rows(idl, { payer: ANY_KEY }, { fixed: other }), [[other, false, 'input'], [ANY_KEY, true, 'input'], [other, false, 'recipe']]);
});

test('remaining accounts an instruction requires are asked for even when trailing optional ones are left out', () => {
  const plain = handIdl([{ name: 'target', writable: true }, { name: 'extra', optional: true }]);
  const idl = { ...plain, instructions: [{ ...plain.instructions[0], omit_unset_optional: true, requires_remaining: 'Sources' }] } as unknown as Idl;
  const other = Keypair.generate().publicKey.toBase58();
  const accounts = resolveAccounts(idl, 'ix', {}, { intermediary: ANY_KEY, inputs: { target: other } });
  assert.equal(accounts[1].pubkey, KLEND, 'extra is unset');
  assert.throws(() => buildInstruction(idl, 'ix', {}, accounts), /^Error: ix: add remaining accounts: Sources$/);
  assert.equal(buildInstruction(idl, 'ix', {}, [...resolveAccounts(idl, 'ix', {}, { intermediary: ANY_KEY, inputs: { target: other, extra: other } }), { pubkey: other, isSigner: false, isWritable: true }]).keys.length, 3);
});

test('a required account without an address is reported before an optional one left out ahead of it', () => {
  const plain = handIdl([{ name: 'a' }, { name: 'opt', optional: true }, { name: 'b' }]);
  const idl = { ...plain, instructions: [{ ...plain.instructions[0], omit_unset_optional: true }] } as unknown as Idl;
  const other = Keypair.generate().publicKey.toBase58();
  const build = (inputs: Record<string, string>) => buildInstruction(idl, 'ix', {}, resolveAccounts(idl, 'ix', {}, { intermediary: ANY_KEY, inputs }));
  assert.throws(() => build({ a: other }), /^Error: ix: no address for b$/);
  assert.throws(() => build({ a: other, b: other }), /^Error: ix: opt is left out but b after it is not, and this program reads accounts by position: set opt too$/);
  assert.equal(build({ a: other, opt: other, b: other }).keys.length, 3);
});
