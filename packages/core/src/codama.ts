import type { Idl } from '@coral-xyz/anchor';
import type { IdlAccount } from './idl.ts';

// Codama IDLs (the rootNode files of solana-program/*) turned into the Anchor 0.30 shape the rest of core reads.
// Only what Borsh encodes byte for byte is converted: anything else skips its instruction with a reason, never a guess.

type Node = Record<string, any>;
type IdlType = Idl['instructions'][number]['args'][number]['type'];
type IdlTypeDef = NonNullable<Idl['types']>[number];

export type Unsupported = { instruction: string; reason: string };
export type CodamaIdl = Idl & { unsupported: Unsupported[] };

class Skip extends Error {}
const skip = (reason: string): never => {
  throw new Skip(reason);
};
// A Skip says why; anything else is a node shaped otherwise than this converter reads.
const why = (error: unknown) => (error instanceof Skip ? error.message : `a node it cannot read (${error instanceof Error ? error.message : String(error)})`);

export const isCodamaIdl = (json: unknown): json is Node =>
  typeof json === 'object' && json !== null && (json as Node).kind === 'rootNode' && typeof (json as Node).program === 'object' && (json as Node).program !== null;

// What the whole file needs. Below it, a node shaped otherwise than this converter reads skips only its own instruction.
function malformed(program: unknown): string | null {
  if (typeof program !== 'object' || program === null) return 'program is not an object';
  const { instructions, definedTypes, name, publicKey } = program as Node;
  if (!Array.isArray(instructions)) return 'program.instructions is not a list';
  if (definedTypes !== undefined && !Array.isArray(definedTypes)) return 'program.definedTypes is not a list';
  if (typeof name !== 'string') return 'program.name is not a string';
  if (publicKey != null && typeof publicKey !== 'string') return 'program.publicKey is not a string';
  return null;
}

const snake = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
const pascal = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

const NUMBERS = new Set(['u8', 'u16', 'u32', 'u64', 'u128', 'i8', 'i16', 'i32', 'i64', 'i128', 'f32', 'f64']);

function number(node: Node): string {
  if (!NUMBERS.has(node.format)) skip(`number format ${node.format}`);
  if (node.endian !== 'le') skip(`big-endian ${node.format}`);
  return node.format;
}

const isU = (node: Node | undefined, format: string) => node?.kind === 'numberTypeNode' && node.format === format && node.endian === 'le';

// The bytes of a constant leading argument: the instruction's discriminator.
function constantBytes(arg: Node): number[] {
  const { type, defaultValue: value } = arg;
  if (type.kind === 'numberTypeNode' && value?.kind === 'numberValueNode') {
    const format = number(type);
    if (format.startsWith('f')) skip(`float discriminator ${format}`);
    const size = Number(format.slice(1)) / 8;
    const buffer = Buffer.alloc(size);
    let n = BigInt(value.number);
    if (n < 0n) n += 1n << BigInt(size * 8);
    for (let i = 0; i < size; i++, n >>= 8n) buffer[i] = Number(n & 0xffn);
    return [...buffer];
  }
  if (type.kind === 'fixedSizeTypeNode' && type.type.kind === 'bytesTypeNode' && value?.kind === 'bytesValueNode' && value.encoding === 'base16') {
    const bytes = Buffer.from(value.data, 'hex');
    if (bytes.length !== type.size) skip(`discriminator ${arg.name} is not ${type.size} bytes`);
    return [...bytes];
  }
  return skip(`constant argument ${arg.name} of ${type.kind}`);
}

/** `programId` stands in for a missing program.publicKey; parseIdl retargets a file that has one. */
export function codamaToAnchor(root: Node, programId?: string): CodamaIdl {
  const shape = malformed(root.program);
  if (shape) throw new Error(`Not an Anchor IDL, nor a well-formed Codama one: ${shape}`);
  const program = root.program as Node;
  const address = program.publicKey || programId;
  if (typeof address !== 'string' || !address) throw new Error('This Codama IDL has no program address (program.publicKey): pass the program id');
  const typeNodes = new Map<string, Node>((program.definedTypes ?? []).map((t: Node) => [t?.name, t]));
  const types = new Map<string, IdlTypeDef | Skip>();

  function definedType(name: string): void {
    const known = types.get(name);
    if (known instanceof Skip) throw known;
    if (known) return;
    const node = typeNodes.get(name) ?? skip(`type ${name} is missing`);
    types.set(name, new Skip(`recursive type ${name}`)); // what a self-reference finds while this one converts
    try {
      types.set(name, { name, type: typeDefBody(node.type) } as IdlTypeDef);
    } catch (error) {
      const failed = new Skip(`type ${name}: ${why(error)}`);
      types.set(name, failed);
      throw failed;
    }
  }

  const fields = (struct: Node) =>
    struct.fields.map((field: Node) => {
      if (field.defaultValueStrategy === 'omitted') skip(`constant field ${field.name}`);
      return { name: snake(field.name), docs: field.docs?.length ? field.docs : undefined, type: type(field.type) };
    });

  function typeDefBody(node: Node): IdlTypeDef['type'] {
    if (node.kind === 'structTypeNode') return { kind: 'struct', fields: fields(node) };
    if (node.kind !== 'enumTypeNode') return { kind: 'type', alias: type(node) } as IdlTypeDef['type'];
    // Borsh writes the variant index as one byte.
    if (!isU(node.size, 'u8')) skip(`enum tag ${node.size?.format}`);
    const variants = node.variants.map((variant: Node, index: number) => {
      if (variant.discriminator !== undefined && variant.discriminator !== index) skip(`enum variant ${variant.name} has tag ${variant.discriminator}`);
      const name = pascal(variant.name);
      if (variant.kind === 'enumEmptyVariantTypeNode') return { name };
      if (variant.kind === 'enumStructVariantTypeNode') return { name, fields: fields(variant.struct) };
      if (variant.kind === 'enumTupleVariantTypeNode') return { name, fields: variant.tuple.items.map(type) };
      return skip(`enum variant ${variant.kind}`);
    });
    return { kind: 'enum', variants };
  }

  function type(node: Node): IdlType {
    switch (node.kind) {
      case 'numberTypeNode':
        return number(node) as IdlType;
      case 'amountTypeNode':
      case 'solAmountTypeNode':
      case 'dateTimeTypeNode':
        return type(node.number);
      case 'publicKeyTypeNode':
        return 'pubkey';
      case 'booleanTypeNode':
        if (!isU(node.size, 'u8')) skip(`bool of ${node.size?.format}`);
        return 'bool';
      case 'optionTypeNode':
        // Borsh's option is a u8 tag and nothing after None. A fixed option pads None, a u32 tag is COption.
        if (!isU(node.prefix, 'u8') || node.fixed) skip(node.fixed ? 'fixed-size option' : `option with a ${node.prefix?.format} tag`);
        return { option: type(node.item) };
      case 'sizePrefixTypeNode':
        if (!isU(node.prefix, 'u32')) skip(`size prefix ${node.prefix?.format}`);
        if (node.type.kind === 'stringTypeNode' && node.type.encoding === 'utf8') return 'string';
        if (node.type.kind === 'bytesTypeNode') return 'bytes';
        return skip(`size prefix over ${node.type.kind}`);
      case 'fixedSizeTypeNode':
        if (node.type.kind === 'bytesTypeNode') return { array: ['u8', node.size] };
        return skip(`fixed size over ${node.type.kind}`);
      case 'arrayTypeNode': {
        const { count } = node;
        if (count.kind === 'fixedCountNode') return { array: [type(node.item), count.value] };
        if (count.kind === 'prefixedCountNode' && isU(count.prefix, 'u32')) return { vec: type(node.item) };
        return skip(count.kind === 'remainderCountNode' ? 'array that runs to the end of the data' : `array count ${count.kind} ${count.prefix?.format ?? ''}`.trim());
      }
      case 'definedTypeLinkNode':
        definedType(node.name);
        return { defined: { name: node.name } };
      default:
        // Includes zeroableOptionTypeNode, remainderOptionTypeNode, bare (unsized) strings and bytes, tuples, maps, sets.
        return skip(node.kind);
    }
  }

  function account(node: Node): IdlAccount {
    // A default, not Anchor's fixed address: the form can still put another key there, as a context state account.
    const address = node.defaultValue?.kind === 'publicKeyValueNode' ? node.defaultValue.publicKey : undefined;
    // "either" means the owner signs, or a multisig does with its signers as remaining accounts: the default is the owner.
    const result: IdlAccount = { name: snake(node.name), writable: !!node.isWritable, signer: !!node.isSigner };
    if (node.isOptional) result.optional = true;
    if (address) result.default_address = address;
    if (node.docs?.length) result.docs = node.docs;
    return result;
  }

  const unsupported: Unsupported[] = [];
  const instructions: Idl['instructions'] = [];
  for (const [index, ix] of (program.instructions as Node[]).entries()) {
    const name = typeof ix?.name === 'string' ? snake(ix.name) : `instruction ${index + 1}`;
    try {
      const args: Node[] = ix.arguments ?? [];
      const prefix = args.findIndex(arg => arg.defaultValueStrategy !== 'omitted');
      const constants = prefix === -1 ? args : args.slice(0, prefix);
      if (!constants.length) skip('no constant leading argument to use as discriminator');
      const rest = args.slice(constants.length);
      const later = rest.find(arg => arg.defaultValueStrategy === 'omitted');
      if (later) skip(`constant argument ${later.name} after the data`);

      // Remaining accounts the program needs come from the form's remaining accounts, which only the intermediary signs.
      const needed: Node[] = (ix.remainingAccounts ?? []).filter((node: Node) => !node.isOptional);
      if (needed.some(node => node.isSigner)) skip('remaining accounts that must sign');
      const requires = needed.map(node => `${node.display?.label ?? node.value?.name ?? 'accounts'}${node.isWritable ? ' (writable)' : ''}`).join(', ');

      const accounts: Node[] = ix.accounts;
      // The program reads an optional account only if it is there, where Anchor would put the program id. Trailing
      // unset ones are left out at build time (omit_unset_optional); which ones in the middle a program expects depends
      // on its data, so such an instruction is skipped.
      const omitted = ix.optionalAccountStrategy === 'omitted';
      if (omitted) {
        const firstOptional = accounts.findIndex(a => a.isOptional);
        if (firstOptional !== -1 && accounts.slice(firstOptional).some(a => !a.isOptional)) skip('optional account before a required one, which the program expects omitted');
      }

      instructions.push({
        name,
        docs: ix.docs?.length ? ix.docs : undefined,
        discriminator: constants.flatMap(constantBytes),
        accounts: accounts.map(account),
        args: rest.map(arg => ({ name: snake(arg.name), docs: arg.docs?.length ? arg.docs : undefined, type: type(arg.type) })),
        ...(omitted && { omit_unset_optional: true }),
        ...(requires && { requires_remaining: requires }),
      } as Idl['instructions'][number]);
    } catch (error) {
      unsupported.push({ instruction: name, reason: why(error) });
    }
  }

  return {
    address,
    metadata: { name: snake(program.name), version: program.version ?? '0.0.0', spec: '0.1.0', description: 'Converted from a Codama IDL' },
    instructions,
    types: [...types.values()].filter((t): t is IdlTypeDef => !(t instanceof Skip)),
    // The simulator names a failed step's custom error from these, as it does for Anchor and Shank programs.
    errors: (Array.isArray(program.errors) ? program.errors : [])
      .filter((e: any) => Number.isInteger(e?.code) && typeof e?.name === 'string')
      .map((e: any) => ({ code: e.code, name: e.name, msg: typeof e.message === 'string' ? e.message : undefined })),
    unsupported,
  };
}
