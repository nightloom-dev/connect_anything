import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as spl from '@solana/spl-token';
import { Keypair, PublicKey, SYSVAR_INSTRUCTIONS_PUBKEY, SYSVAR_RENT_PUBKEY, SystemProgram, type TransactionInstruction } from '@solana/web3.js';
import { buildInstruction, isCodamaIdl, parseIdl, resolveAccounts, type CodamaIdl } from '../src/index.ts';

// The Codama IDLs published at the root of solana-program/token and solana-program/token-2022.
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`fixtures/${name}.codama.json`, import.meta.url), 'utf8'));

const [source, destination, mint, delegate, owner] = Array.from({ length: 5 }, () => Keypair.generate().publicKey);
const amount = 2n ** 63n + 5n; // past 2^53 and with the top bit set, so a lossy u64 path would show
// Every non-signer account goes through the form inputs by name; the one signer is the intermediary.
const inputs = Object.fromEntries(
  Object.entries({ source, destination, mint, delegate, token: destination, account: source, owned: source }).map(([k, v]) => [k, v.toBase58()]),
);

type Case = [name: string, args: Record<string, unknown>, official: (programId: PublicKey) => TransactionInstruction, hints?: Record<string, null>];
const CASES: Case[] = [
  ['transfer', { amount: amount.toString() }, p => spl.createTransferInstruction(source, destination, owner, amount, [], p)],
  ['transfer_checked', { amount: amount.toString(), decimals: 6 }, p => spl.createTransferCheckedInstruction(source, mint, destination, owner, amount, 6, [], p)],
  ['approve', { amount: amount.toString() }, p => spl.createApproveInstruction(source, delegate, owner, amount, [], p)],
  ['mint_to', { amount: amount.toString() }, p => spl.createMintToInstruction(mint, destination, owner, amount, [], p)],
  ['burn', { amount: amount.toString() }, p => spl.createBurnInstruction(source, mint, owner, amount, [], p)],
  ['close_account', {}, p => spl.createCloseAccountInstruction(source, destination, owner, [], p)],
  ['sync_native', {}, p => spl.createSyncNativeInstruction(source, p)],
  ['initialize_account3', { owner: owner.toBase58() }, p => spl.createInitializeAccount3Instruction(source, mint, owner, p)],
  // spl-token always writes the 32 key bytes after an option tag, so these match Borsh only with Some.
  ['initialize_mint', { decimals: 9, mint_authority: owner.toBase58(), freeze_authority: delegate.toBase58() }, p => spl.createInitializeMintInstruction(mint, 9, owner, delegate, p)],
  ['set_authority', { authority_type: 'CloseAccount', new_authority: delegate.toBase58() }, p => spl.createSetAuthorityInstruction(source, owner, spl.AuthorityType.CloseAccount, delegate, [], p)],
];

for (const [file, programId] of [
  ['spl_token', spl.TOKEN_PROGRAM_ID],
  ['spl_token_2022', spl.TOKEN_2022_PROGRAM_ID],
] as const) {
  test(`Codama ${file}: instructions built from the converted IDL match @solana/spl-token byte for byte`, async () => {
    const idl = await parseIdl(JSON.stringify(fixture(file)));
    assert.equal(idl.address, programId.toBase58());
    for (const [name, args, official, hints] of CASES) {
      const accounts = resolveAccounts(idl, name, args, { intermediary: owner.toBase58(), inputs }, hints);
      const built = buildInstruction(idl, name, args, accounts);
      const expected = official(programId);
      assert.equal(built.programId.toBase58(), expected.programId.toBase58(), name);
      assert.equal(built.data.toString('hex'), expected.data.toString('hex'), `${name} data`);
      assert.deepEqual(
        built.keys.map(k => [k.pubkey.toBase58(), k.isSigner, k.isWritable]),
        expected.keys.map(k => [k.pubkey.toBase58(), k.isSigner, k.isWritable]),
        `${name} accounts`,
      );
    }
  });
}

test('Codama: what Borsh cannot encode exactly is listed in unsupported, not converted', async () => {
  const token = (await parseIdl(fixture('spl_token'))) as CodamaIdl;
  assert.deepEqual(token.unsupported, [
    { instruction: 'ui_amount_to_amount', reason: 'stringTypeNode' },
    { instruction: 'batch', reason: 'array that runs to the end of the data' },
  ]);
  const token2022 = (await parseIdl(fixture('spl_token_2022'))) as CodamaIdl;
  assert.ok(token2022.unsupported.some(u => u.instruction === 'initialize_transfer_hook' && u.reason === 'zeroableOptionTypeNode'));
  assert.ok(!token2022.instructions.some(ix => token2022.unsupported.some(u => u.instruction === ix.name)));

  const u8 = { kind: 'numberTypeNode', format: 'u8', endian: 'le' };
  const ix = (name: string, type: object) => ({
    kind: 'instructionNode',
    name,
    accounts: [],
    arguments: [
      { kind: 'instructionArgumentNode', name: 'discriminator', type: u8, defaultValue: { kind: 'numberValueNode', number: 1 }, defaultValueStrategy: 'omitted' },
      { kind: 'instructionArgumentNode', name: 'value', type },
    ],
  });
  const root = {
    kind: 'rootNode',
    program: {
      name: 'demoProgram',
      publicKey: spl.TOKEN_PROGRAM_ID.toBase58(),
      definedTypes: [],
      instructions: [
        ix('fine', { kind: 'optionTypeNode', fixed: false, prefix: u8, item: u8 }),
        ix('cOption', { kind: 'optionTypeNode', fixed: false, prefix: { ...u8, format: 'u32' }, item: { kind: 'publicKeyTypeNode' } }),
        ix('bigEndian', { ...u8, format: 'u16', endian: 'be' }),
      ],
    },
  };
  const retargeted = PublicKey.unique().toBase58();
  const idl = (await parseIdl(root, { programId: retargeted })) as CodamaIdl;
  assert.deepEqual(idl.unsupported, [
    { instruction: 'c_option', reason: 'option with a u32 tag' },
    { instruction: 'big_endian', reason: 'big-endian u16' },
  ]);
  const built = buildInstruction(idl, 'fine', { value: 7 }, []);
  assert.equal(built.programId.toBase58(), retargeted);
  assert.equal(built.data.toString('hex'), '010107');
  assert.throws(() => buildInstruction(idl, 'c_option', { value: null }, []), /"c_option" is not in the IDL/);
});

test('Codama: a key the IDL gives as a default fills its account until a hint or input names another', async () => {
  const idl = await parseIdl(fixture('spl_token_2022'));
  const slot = (hints = {}, more = {}) =>
    resolveAccounts(idl, 'configure_confidential_transfer_account', {}, { intermediary: owner.toBase58(), inputs: { ...inputs, ...more } }, hints).find(
      account => account.name === 'instructions_sysvar_or_context_state',
    )!;
  const contextState = Keypair.generate().publicKey.toBase58();
  assert.deepEqual([slot().pubkey, slot().source], [SYSVAR_INSTRUCTIONS_PUBKEY.toBase58(), 'auto']);
  const typed = slot({}, { instructions_sysvar_or_context_state: contextState });
  assert.deepEqual([typed.pubkey, typed.source], [contextState, 'input']);
  const hinted = slot({ instructions_sysvar_or_context_state: contextState });
  assert.deepEqual([hinted.pubkey, hinted.source], [contextState, 'recipe']);
});

test('Codama: trailing optional accounts the program expects left out are kept, and go on the wire only when set', async () => {
  const idl = await parseIdl(fixture('spl_token_2022'));
  const name = 'configure_confidential_transfer_account_with_registry';
  const registry = Keypair.generate().publicKey.toBase58();
  const system = SystemProgram.programId.toBase58();
  const keys = (more: Record<string, string> = {}) =>
    buildInstruction(idl, name, {}, resolveAccounts(idl, name, {}, { intermediary: owner.toBase58(), inputs: { ...inputs, elgamal_registry: registry, ...more } })).keys.map(k => [
      k.pubkey.toBase58(),
      k.isSigner,
      k.isWritable,
    ]);
  const required = [
    [destination.toBase58(), false, true],
    [mint.toBase58(), false, false],
    [registry, false, false],
  ];

  // Neither is filled in on its own: the payer would make the program reallocate, which it can only do with the system program.
  assert.deepEqual(keys(), required, 'both left out unless asked for');
  assert.deepEqual(keys({ payer: owner.toBase58(), system_program: system }), [...required, [owner.toBase58(), true, true], [system, false, false]], 'both set');
  assert.throws(() => keys({ system_program: system }), /payer is left out but system_program after it is not/);
  const ownWallet = Keypair.generate().publicKey.toBase58();
  assert.throws(
    () => keys({ payer: ownWallet, system_program: system }),
    /^Error: configure_confidential_transfer_account_with_registry: payer signs, and Connect signs only as the intermediary: use the intermediary or leave it out$/,
  );

  // A default does not fill such an account either: sync_native's rent sysvar goes only when asked for.
  const syncNative = (more: Record<string, string> = {}) =>
    buildInstruction(idl, 'sync_native', {}, resolveAccounts(idl, 'sync_native', {}, { intermediary: owner.toBase58(), inputs: { ...inputs, ...more } })).keys.map(k => k.pubkey.toBase58());
  assert.deepEqual(syncNative(), [source.toBase58()]);
  assert.deepEqual(syncNative({ rent: SYSVAR_RENT_PUBKEY.toBase58() }), [source.toBase58(), SYSVAR_RENT_PUBKEY.toBase58()]);
});

test('Codama: remaining accounts the program needs are asked for, and build like @solana/spl-token', async () => {
  const token2022 = await parseIdl(fixture('spl_token_2022'));
  const needs = (name: string) => (token2022.instructions.find(ix => ix.name === name) as { requires_remaining?: string }).requires_remaining;
  assert.equal(needs('withdraw_withheld_tokens_from_accounts'), 'Source Accounts (writable)');
  assert.equal(needs('harvest_withheld_tokens_to_mint'), 'Source Accounts (writable)');
  assert.equal(needs('initialize_multisig2'), 'Signers');
  assert.equal(needs('transfer'), undefined, 'optional multisig signers are not asked for');

  const signers = [delegate, destination];
  for (const [file, programId] of [
    ['spl_token', spl.TOKEN_PROGRAM_ID],
    ['spl_token_2022', spl.TOKEN_2022_PROGRAM_ID],
  ] as const) {
    const idl = await parseIdl(fixture(file));
    const named = resolveAccounts(idl, 'initialize_multisig', { m: 2 }, { intermediary: owner.toBase58(), inputs: { multisig: source.toBase58() } });
    assert.throws(() => buildInstruction(idl, 'initialize_multisig', { m: 2 }, named), /^Error: initialize_multisig: add remaining accounts: Signers$/);
    const built = buildInstruction(idl, 'initialize_multisig', { m: 2 }, [...named, ...signers.map(pubkey => ({ pubkey, isSigner: false, isWritable: false }))]);
    const expected = spl.createInitializeMultisigInstruction(source, signers, 2, programId);
    assert.equal(built.data.toString('hex'), expected.data.toString('hex'), file);
    assert.deepEqual(
      built.keys.map(k => [k.pubkey.toBase58(), k.isSigner, k.isWritable]),
      expected.keys.map(k => [k.pubkey.toBase58(), k.isSigner, k.isWritable]),
      file,
    );
  }
});

test('Codama: a file without its program address takes the program id, and without one says to pass it', async () => {
  const { program, ...root } = fixture('spl_token');
  for (const publicKey of [undefined, '']) {
    const bare = { ...root, program: { ...program, publicKey } };
    await assert.rejects(parseIdl(bare), /^Error: This Codama IDL has no program address \(program\.publicKey\): pass the program id$/);
    assert.equal((await parseIdl(bare, { programId: spl.TOKEN_PROGRAM_ID.toBase58() })).address, spl.TOKEN_PROGRAM_ID.toBase58());
  }
});

test('Codama: a malformed file is refused as a whole, a malformed instruction only on its own', async () => {
  assert.equal(isCodamaIdl({ kind: 'rootNode', program: null }), false);
  await assert.rejects(parseIdl({ kind: 'rootNode', program: null }), /^Error: Not an Anchor IDL/);
  const program = { name: 'demo', publicKey: spl.TOKEN_PROGRAM_ID.toBase58(), instructions: [] as unknown[] };
  for (const [broken, reason] of [
    [{ instructions: 'x' }, 'program.instructions is not a list'],
    [{ definedTypes: {} }, 'program.definedTypes is not a list'],
    [{ name: 5 }, 'program.name is not a string'],
    [{ publicKey: 5 }, 'program.publicKey is not a string'],
  ] as const) {
    await assert.rejects(parseIdl({ kind: 'rootNode', program: { ...program, ...broken } }), new RegExp(`^Error: Not an Anchor IDL, nor a well-formed Codama one: ${reason.replace('.', '\\.')}$`));
  }

  const u8 = { kind: 'numberTypeNode', format: 'u8', endian: 'le' };
  const discriminator = { kind: 'instructionArgumentNode', name: 'discriminator', type: u8, defaultValue: { kind: 'numberValueNode', number: 1 }, defaultValueStrategy: 'omitted' };
  const ix = (name: string, value?: object, more: object = {}) => ({ kind: 'instructionNode', name, accounts: [], arguments: [discriminator, ...(value ? [{ kind: 'instructionArgumentNode', name: 'value', type: value }] : [])], ...more });
  const idl = (await parseIdl({
    kind: 'rootNode',
    program: {
      ...program,
      definedTypes: [{ kind: 'definedTypeNode', name: 'noFields', type: { kind: 'structTypeNode' } }, null],
      instructions: [
        ix('fine', u8),
        ix('noAccounts', u8, { accounts: undefined }),
        ix('sizeNotCount', { kind: 'arrayTypeNode', item: u8, size: 4 }),
        ix('structWithoutFields', { kind: 'definedTypeLinkNode', name: 'noFields' }),
        null,
      ],
    },
  })) as CodamaIdl;
  assert.deepEqual(idl.instructions.map(i => i.name), ['fine']);
  assert.deepEqual(idl.unsupported.map(u => u.instruction), ['no_accounts', 'size_not_count', 'struct_without_fields', 'instruction 5']);
  assert.ok(idl.unsupported.every(u => typeof u.reason === 'string' && u.reason.length > 0));
  assert.match(idl.unsupported[0].reason, /^a node it cannot read \(/);
  assert.match(idl.unsupported[2].reason, /^type noFields: a node it cannot read \(/);
});

test('Codama: the program errors carry over, so a failed step can be named', async () => {
  for (const [file, count] of [['spl_token', 20], ['spl_token_2022', 0]] as const) {
    const root = JSON.parse(readFileSync(new URL(`./fixtures/${file}.codama.json`, import.meta.url), 'utf8'));
    const idl = await parseIdl(root);
    const expected = root.program.errors.length;
    assert.ok(expected > 0);
    if (count) assert.equal(expected, count);
    assert.equal(idl.errors?.length, expected);
    const first = root.program.errors[0];
    assert.deepEqual(idl.errors?.find(e => e.code === first.code), { code: first.code, name: first.name, msg: first.message });
  }
});

