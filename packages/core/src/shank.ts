import type { Idl } from '@coral-xyz/anchor';

// Shank (Metaplex) IDLs look like legacy Anchor ones, but each instruction starts with its own small `discriminant`
// instead of the 8-byte sighash, so Anchor's converter would give them the wrong bytes. This turns one into the 0.30
// shape with the same names Anchor's converter gives a legacy IDL: instructions, accounts and fields in snake_case,
// types and enum variants as they are.

export type Unsupported = { instruction: string; reason: string };

type Json = any;

export const isShankIdl = (json: unknown): boolean => (json as Json)?.metadata?.origin === 'shank';

// heck's to_snake_case, as anchor-lang-idl applies it, for the names Shank writes (camelCase and PascalCase).
const snake = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();

const PRIMITIVES = new Set(['bool', 'u8', 'i8', 'u16', 'i16', 'u32', 'i32', 'u64', 'i64', 'u128', 'i128', 'f32', 'f64', 'string', 'bytes']);
const DISCRIMINANT_SIZE: Record<string, number> = { u8: 1, u16: 2, u32: 4 };

class Skip extends Error {}

export function shankToAnchor(json: unknown, programId?: string): { idl: Idl; unsupported: Unsupported[] } {
  const shank = json as Json;
  const address = programId ?? shank.metadata?.address;
  if (typeof address !== 'string' || !address) throw new Error('This Shank IDL has no metadata.address: pass the program id');

  // Account structs are types an argument can name too, as Anchor's legacy converter reads them; on a name in both,
  // the one under types wins.
  const definitions = new Map<string, Json>([...(shank.accounts ?? []), ...(shank.types ?? [])].map((t: Json) => [t.name, t]));
  // A defined type converts once; one that cannot keeps its reason for every instruction that reaches it.
  const done = new Map<string, Json | Skip>();

  const type = (t: Json): Json => {
    if (typeof t === 'string') {
      if (t === 'publicKey') return 'pubkey';
      if (PRIMITIVES.has(t)) return t;
    } else if (t && typeof t === 'object') {
      if ('option' in t) return { option: type(t.option) };
      if ('vec' in t) return { vec: type(t.vec) };
      if ('array' in t && typeof t.array[1] === 'number') return { array: [type(t.array[0]), t.array[1]] };
      if ('defined' in t) {
        const name = typeof t.defined === 'string' ? t.defined : t.defined?.name;
        define(name);
        return { defined: { name } };
      }
    }
    // hashMap, bTreeMap, hashSet, tuple, coption: Anchor 0.30 has no type that writes the same bytes.
    throw new Skip(`type ${JSON.stringify(t)} has no Anchor 0.30 equivalent`);
  };

  const fields = (list: Json[]) =>
    list.map(f => (typeof f === 'object' && f !== null && 'name' in f ? { name: snake(f.name), docs: f.docs, type: type(f.type) } : type(f)));

  function define(name: string): void {
    const known = done.get(name);
    if (known instanceof Skip) throw known;
    if (known) return;
    const definition = definitions.get(name);
    if (!definition) throw new Skip(`type ${name} is missing from the IDL`);
    done.set(name, { name }); // a placeholder, so a recursive type ends here and fieldType reports it
    try {
      const { kind } = definition.type;
      let converted: Json;
      if (kind === 'struct') {
        converted = { kind, fields: definition.type.fields?.length ? fields(definition.type.fields) : undefined };
      } else if (kind === 'enum') {
        const variants = definition.type.variants.map((v: Json) => ({ name: v.name, ...(v.fields?.length ? { fields: fields(v.fields) } : {}) }));
        converted = { kind, variants };
      } else {
        throw new Skip(`type ${name} is a ${kind}`);
      }
      done.set(name, { name, docs: definition.docs, type: converted });
    } catch (error) {
      const reason = error instanceof Skip ? new Skip(`${error.message} (in ${name})`) : error;
      done.set(name, reason as Skip);
      throw reason;
    }
  }

  const unsupported: Unsupported[] = [];
  const converted: [string, Json][] = (shank.instructions ?? []).flatMap((ix: Json) => {
    try {
      const { type: discriminantType, value } = ix.discriminant ?? {};
      const size = DISCRIMINANT_SIZE[discriminantType];
      if (!size || !Number.isInteger(value)) throw new Skip(`discriminant ${JSON.stringify(ix.discriminant)} is not a u8, u16 or u32`);
      const discriminator = Array.from({ length: size }, (_, i) => (value >> (8 * i)) & 0xff);
      const accounts = ix.accounts.map((a: Json) => {
        if ('accounts' in a) throw new Skip('account groups are not read from Shank IDLs');
        const optional = Boolean(a.isOptional ?? a.optional);
        // An optional signer is what the program accepts signed or not, and it signs when it can: resolveAccounts signs it
        // when it is the intermediary, the only key that signs here.
        const optionalSigner = Boolean(a.isOptionalSigner) && !a.isSigner;
        const docs = [...(a.docs ?? (a.desc ? [a.desc] : [])), ...(optionalSigner ? ['Signs when it is the intermediary.'] : [])];
        return { name: snake(a.name), docs, writable: Boolean(a.isMut), signer: Boolean(a.isSigner), optional, ...(optionalSigner && { optionalSigner }) };
      });
      const args = ix.args.map((arg: Json) => ({ name: snake(arg.name), docs: arg.docs, type: type(arg.type) }));
      // With the legacy strategy an absent optional account is left out of the list, where Anchor puts the program id.
      const omit = ix.legacyOptionalAccountsStrategy ? { omit_unset_optional: true } : {};
      return [[ix.name, { name: snake(ix.name), docs: ix.docs ?? [], discriminator, accounts, args, ...omit }]];
    } catch (error) {
      if (!(error instanceof Skip)) throw error;
      unsupported.push({ instruction: ix.name, reason: error.message });
      return [];
    }
  });

  // A type converted while one it reaches was still a placeholder can point at one that failed after it: B { a: A }
  // does when A fails on a later field. Drop it too, and every type and instruction that reaches a dropped one.
  const refs = (node: Json): string[] =>
    node && typeof node === 'object' ? ('defined' in node ? [node.defined.name] : Object.values(node).flatMap(refs)) : [];
  const droppedIn = (node: Json) => refs(node).map(ref => done.get(ref)).find(t => t instanceof Skip);
  for (let again = true; again; ) {
    again = false;
    for (const [name, t] of done) {
      const cause = !(t instanceof Skip) && droppedIn(t.type);
      if (cause) {
        done.set(name, new Skip(`${cause.message} (in ${name})`));
        again = true;
      }
    }
  }
  const instructions = converted.flatMap(([shankName, ix]) => {
    const cause = droppedIn(ix.args);
    if (!cause) return [ix];
    unsupported.push({ instruction: shankName, reason: cause.message });
    return [];
  });

  const types = [...done.values()].filter(t => !(t instanceof Skip));
  const errors = shank.errors?.map(({ code, name, msg }: Json) => ({ code, name, msg }));
  const idl = { address, metadata: { name: shank.name ?? 'unnamed', version: shank.version ?? '0.0.0', spec: '0.1.0' }, instructions, types, errors };
  return { idl: idl as unknown as Idl, unsupported };
}
