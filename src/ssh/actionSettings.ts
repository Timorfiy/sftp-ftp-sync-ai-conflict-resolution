import { z } from 'zod';

export const OUTPUT_LIMIT = 256 * 1024;
export const actionId = z.string().regex(/^custom\.[a-z][a-z0-9._-]{0,62}$/);
const clean = z.string().min(1).max(512).regex(/^[^\p{Cc}\p{Cf}]+$/u);
export const absolutePath = clean.refine(value =>
  value.startsWith('/') && !value.includes('\\') && !value.split('/').some(s => s === '..' || s === '.'));
export const argumentName = z.string().regex(/^[a-z][A-Za-z0-9_]{0,30}$/)
  .refine(key => !/^(?:constructor|prototype|password|passphrase|token|secret|env|cwd|command|program|interpreter)$/i.test(key));
export const argumentValue = clean.refine(value => !value.startsWith('-'));
const argument = z.union([
  clean,
  z.strictObject({
    name: argumentName, type: z.literal('integer'),
    minimum: z.number().int().nonnegative(), maximum: z.number().int().nonnegative(),
  }).refine(value => value.maximum >= value.minimum),
  z.strictObject({
    name: argumentName, type: z.literal('choice'), values: z.array(argumentValue).min(1).max(32),
  }),
]);
export const customAction = z.strictObject({
  id: actionId, program: absolutePath,
  arguments: z.array(argument).max(16),
  workingDirectory: absolutePath.optional(),
  maxOutputBytes: z.number().int().min(1).max(OUTPUT_LIMIT).optional(),
  timeoutSeconds: z.number().int().min(1).max(86400).optional(),
}).refine(value => {
  const keys = value.arguments.flatMap(arg => typeof arg === 'string' ? [] : [arg.name]);
  return new Set(keys).size === keys.length;
});
export const customActions = z.array(customAction).max(32)
  .refine(items => new Set(items.map(item => item.id)).size === items.length);
export type CustomAction = z.infer<typeof customAction>;
