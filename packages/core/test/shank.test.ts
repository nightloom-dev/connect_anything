import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { BorshCoder, BorshInstructionCoder } from '@coral-xyz/anchor';
import { Keypair } from '@solana/web3.js';
import { buildInstruction, isShankIdl, parseIdl, resolveAccounts, shankToAnchor, skippedInstructions } from '../src/index.ts';
import { flatten } from '../src/idl.ts';
import { recordedInstructions } from './recorded.ts';

delete process.env.SIM_URL;

const METADATA_PROGRAM = 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s';
// metaplex-foundation/mpl-token-metadata, idls/token_metadata.json (Apache-2.0), as Shank wrote it.
const SHANK = JSON.parse(readFileSync(new URL('fixtures/token_metadata.shank.json', import.meta.url), 'utf8'));
// Successful mainnet transactions and the top-level Token Metadata instructions they hold, as [fixture, instruction].
const RECORDED = [
  ['create_metadata_account_v3', 'create_metadata_account_v3'],
  ['create-mint-verify', 'create'],
  ['create-mint-verify', 'verify'],
  ['update_metadata_account_v2', 'update_metadata_account_v2'],
  ['collect', 'collect'],
];

const recorded = (fixture: string, discriminant: number) =>
  recordedInstructions(`token_metadata-${fixture}`).find(ix => ix.programId === METADATA_PROGRAM && ix.data[0] === discriminant)!;

test('parseIdl reads a Shank IDL locally, with its own discriminants and the converter names', async () => {
  assert.ok(isShankIdl(SHANK));
  const idl = await parseIdl(SHANK); // no SIM_URL: a Shank IDL never goes to the converter
  assert.equal(idl.address, METADATA_PROGRAM);
  const ix = idl.instructions.find(i => i.name === 'create_metadata_account_v3')!;
  assert.deepEqual(ix.discriminator, [33]);
  assert.deepEqual(ix.args.map(a => a.name), ['create_metadata_account_args_v3']);
  const accounts = flatten(ix.accounts).map(({ account }) => [account.name, account.writable, account.signer, account.optional]);
  assert.deepEqual(accounts[0], ['metadata', true, false, false]);
  assert.deepEqual(accounts[2], ['mint_authority', false, true, false]);
  // Legacy optional accounts strategy: rent stays optional, and the instruction says to leave it out when it is unset.
  assert.deepEqual(accounts[6], ['rent', false, false, true]);
  assert.equal((ix as { omit_unset_optional?: boolean }).omit_unset_optional, true);
  // Without the legacy strategy an optional account is an Anchor optional account, with the program id in its place.
  const create = idl.instructions.find(i => i.name === 'create')!;
  assert.ok(flatten(create.accounts).some(({ account }) => account.optional));
  assert.equal((create as { omit_unset_optional?: boolean }).omit_unset_optional, undefined);

  // What it could not convert stays listed, for the builder to show.
  assert.deepEqual(skippedInstructions(idl), shankToAnchor(SHANK).unsupported);
  assert.ok(skippedInstructions(idl).some(u => u.instruction === 'Transfer'));

  const fork = Keypair.generate().publicKey.toBase58();
  assert.equal((await parseIdl(JSON.stringify(SHANK), { programId: fork })).address, fork);
});

for (const [fixture, kind] of RECORDED) {
  test(`mainnet ${kind}: decode the real data and build it again byte for byte`, () => {
    const { idl } = shankToAnchor(SHANK);
    const ix = idl.instructions.find(i => i.name === kind)!;
    const real = recorded(fixture, ix.discriminator[0]);
    const decoded = new BorshInstructionCoder(idl).decode(real.data);
    assert.equal(decoded?.name, kind);
    const names = flatten(ix.accounts);
    // With the legacy optional accounts strategy a transaction leaves absent trailing accounts out: those must be
    // optional, and left unset they are left out again.
    const leftOut = names.slice(real.accounts.length);
    assert.ok(leftOut.every(({ account }) => account.optional && (ix as { omit_unset_optional?: boolean }).omit_unset_optional), 'one account per IDL account, in order');
    const accounts = [...real.accounts, ...leftOut.map(() => ({ pubkey: null, isSigner: false, isWritable: false }))];
    names.slice(0, real.accounts.length).forEach(({ path, account }, i) => {
      const absent = real.accounts[i].pubkey === METADATA_PROGRAM; // an optional account left empty
      if (account.signer && !absent) assert.ok(real.accounts[i].isSigner, `${path} signs`);
      if (account.writable && !absent) assert.ok(real.accounts[i].isWritable, `${path} is writable`);
    });
    const built = buildInstruction(idl, kind, decoded!.data as Record<string, unknown>, accounts);
    assert.equal(built.programId.toBase58(), METADATA_PROGRAM);
    assert.equal(built.data.toString('hex'), real.data.toString('hex'));
    assert.deepEqual(built.keys.map(k => k.pubkey.toBase58()), real.accounts.map(a => a.pubkey));
  });
}

test('VerifyCollection without a collection authority record leaves it out, and with one passes it', () => {
  const { idl } = shankToAnchor(SHANK);
  const [intermediary, ...keys] = Array.from({ length: 6 }, () => Keypair.generate().publicKey.toBase58());
  const [metadata, collectionMint, collection, masterEdition, record] = keys;
  const inputs = { metadata, collection_mint: collectionMint, collection, collection_master_edition_account: masterEdition };
  const build = (more: Record<string, string>) =>
    buildInstruction(idl, 'verify_collection', {}, resolveAccounts(idl, 'verify_collection', {}, { intermediary, inputs: { ...inputs, ...more } }));
  const wire = [metadata, intermediary, intermediary, collectionMint, collection, masterEdition];
  const without = build({});
  assert.deepEqual([without.data.toString('hex'), without.keys.map(k => k.pubkey.toBase58())], ['12', wire]);
  assert.deepEqual(build({ collection_authority_record: record }).keys.map(k => k.pubkey.toBase58()), [...wire, record]);
});

test('an instruction without exact Borsh bytes is left out and listed: real Transfer and Mint with a hashMap argument', () => {
  const { idl, unsupported } = shankToAnchor(SHANK);
  for (const real of [recorded('transfer', 49), recorded('create-mint-verify', 43)]) {
    assert.equal(new BorshInstructionCoder(idl).decode(real.data), null);
  }
  assert.ok(!idl.instructions.some(i => i.name === 'transfer' || i.name === 'mint'));
  const entry = unsupported.find(u => u.instruction === 'Transfer');
  assert.match(entry!.reason, /hashMap/);
  assert.deepEqual(unsupported.map(u => u.instruction).sort(), ['Delegate', 'Lock', 'Mint', 'Transfer', 'Unlock', 'Update', 'Use']);
});

test('a Shank IDL needs a program id, and a discriminant or type it cannot write exactly is refused', () => {
  const { metadata, ...noAddress } = SHANK;
  assert.throws(() => shankToAnchor({ ...noAddress, metadata: { origin: 'shank' } }), /metadata\.address/);
  const odd = {
    ...SHANK,
    instructions: [
      { name: 'Wide', discriminant: { type: 'u64', value: 1 }, accounts: [], args: [] },
      { name: 'Pair', discriminant: { type: 'u8', value: 2 }, accounts: [], args: [{ name: 'pair', type: { tuple: ['u8', 'u8'] } }] },
      { name: 'Two', discriminant: { type: 'u16', value: 258 }, accounts: [], args: [] },
    ],
  };
  const { idl, unsupported } = shankToAnchor(odd);
  assert.deepEqual(unsupported.map(u => u.instruction), ['Wide', 'Pair']);
  assert.deepEqual(idl.instructions[0].discriminator, [2, 1]);
});

test('an optional signer signs when it is the intermediary: the update authority of a real CreateMetadataAccountV3', () => {
  const { idl } = shankToAnchor(SHANK);
  const real = recorded('create_metadata_account_v3', 33);
  const args = new BorshInstructionCoder(idl).decode(real.data)!.data as Record<string, unknown>;
  const [metadata, mint, payer, , , systemProgram] = real.accounts.map(a => a.pubkey);
  const build = (updateAuthority: string) => {
    const inputs = { metadata, mint, update_authority: updateAuthority, system_program: systemProgram };
    const accounts = resolveAccounts(idl, 'create_metadata_account_v3', args, { intermediary: payer, inputs });
    return buildInstruction(idl, 'create_metadata_account_v3', args, accounts);
  };
  // As on mainnet: the payer is the mint authority and the update authority too, and signs as all three.
  const signed = build(payer);
  assert.deepEqual(signed.keys.slice(2, 5).map(k => [k.pubkey.toBase58(), k.isSigner]), [[payer, true], [payer, true], [payer, true]]);
  assert.deepEqual([signed.data, signed.keys.map(k => k.pubkey.toBase58())], [real.data, real.accounts.map(a => a.pubkey)]);
  const other = Keypair.generate().publicKey.toBase58();
  assert.deepEqual([build(other).keys[4].pubkey.toBase58(), build(other).keys[4].isSigner], [other, false]);
});

test('mutually recursive types: one that fails takes every type and instruction that reaches it along', () => {
  const ix = (name: string, value: number, type: string) => ({ name, discriminant: { type: 'u8', value }, accounts: [], args: [{ name: 'arg', type: { defined: type } }] });
  const odd = {
    ...SHANK,
    instructions: [ix('UsesA', 1, 'A'), ix('UsesB', 2, 'B'), ix('UsesC', 3, 'C')],
    types: [
      { name: 'A', type: { kind: 'struct', fields: [{ name: 'b', type: { defined: 'B' } }, { name: 'm', type: { hashMap: ['u8', 'u8'] } }] } },
      { name: 'B', type: { kind: 'struct', fields: [{ name: 'a', type: { option: { defined: 'A' } } }] } },
      { name: 'C', type: { kind: 'struct', fields: [{ name: 'x', type: 'u8' }] } },
    ],
  };
  const { idl, unsupported } = shankToAnchor(odd);
  assert.deepEqual(unsupported.map(u => u.instruction), ['UsesA', 'UsesB']);
  assert.match(unsupported[1].reason, /hashMap.*\(in A\) \(in B\)$/);
  assert.deepEqual([idl.instructions.map(i => i.name), idl.types!.map(t => t.name)], [['uses_c'], ['C']]);
  new BorshCoder(idl); // builds every type layout, and B pointing at a dropped A made it throw
  assert.equal(buildInstruction(idl, 'uses_c', { arg: { x: 7 } }, []).data.toString('hex'), '0307');
});

test('an argument can name an account struct, and a type of the same name wins over it', () => {
  const config = (field: string) => ({ name: 'Config', type: { kind: 'struct', fields: [{ name: field, type: 'u16' }] } });
  const idl = (types: unknown[]) =>
    shankToAnchor({
      ...SHANK,
      instructions: [{ name: 'SetConfig', discriminant: { type: 'u8', value: 9 }, accounts: [], args: [{ name: 'config', type: { defined: 'Config' } }] }],
      accounts: [config('fromAccount')],
      types,
    });
  const fromAccount = idl([]);
  assert.deepEqual(fromAccount.unsupported, []);
  assert.equal(buildInstruction(fromAccount.idl, 'set_config', { config: { from_account: 258 } }, []).data.toString('hex'), '090201');
  assert.deepEqual(idl([config('fromType')]).idl.types![0].type, { kind: 'struct', fields: [{ name: 'from_type', docs: undefined, type: 'u16' }] });
});
