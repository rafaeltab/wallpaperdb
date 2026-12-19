import { z } from 'zod';
import type { Decoder } from './requests.js';

const nameOf = (fragment: string) => /^fragment (\w+)/.exec(fragment)?.[1];

function spreads(fragment: string, other: string): boolean {
  return new RegExp(`\\.\\.\\.${nameOf(other)}\\b`).test(fragment);
}

/**
 * Defines a fragment that selects `fields` of an object, each with its `nested` selection or as it
 * is, together with the `shared` fragments it needs. GitHub rejects a fragment no query uses.
 */
export function selectFields(
  { name, type }: { readonly name: string; readonly type: string },
  fields: readonly string[],
  nested: Readonly<Record<string, string>>,
  shared: readonly string[]
): readonly string[] {
  const lines = [...fields].sort().map((field) => `  ${nested[field] ?? field}`);
  const selecting = `fragment ${name} on ${type} {\n${lines.join('\n')}\n}`;
  const needed = new Set([selecting]);
  for (const fragment of needed) {
    for (const other of shared) if (spreads(fragment, other)) needed.add(other);
  }
  return [...shared.filter((fragment) => needed.has(fragment)), selecting];
}

/** Decodes only these fields of an object. A list of names does not tell the compiler which. */
export function fieldsOf<Whole, Field extends keyof Whole & string>(
  shape: { readonly [Name in keyof Whole]: z.ZodTypeAny },
  fields: readonly Field[]
) {
  const picked = Object.fromEntries(fields.map((field) => [field, shape[field]]));
  // biome-ignore lint/plugin/noTypeAssertion: Object.fromEntries returns a string-keyed record rather than the picked field names
  return z.object(picked) as unknown as Decoder<Pick<Whole, Field>>;
}
