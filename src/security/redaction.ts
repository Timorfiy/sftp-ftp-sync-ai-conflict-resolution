const REDACTED = '[REDACTED]';
const MAX_SECRETS_PER_SCOPE = 64;

const activeScopes = new Set<RedactionScope>();
let revision = 0;

function isSensitiveField(key: string): boolean {
  const normalized = key.replace(/[-_]/g, '').toLocaleLowerCase('en-US');
  return (
    /password|passwd|passphrase|secret|token|apikey/.test(normalized) ||
    [
      'privatekey',
      'key',
      'cert',
      'certificate',
      'pfx',
      'interactiveauth',
      'interactiveanswer',
      'interactiveanswers',
      'answer',
      'answers',
    ].includes(normalized)
  );
}

function replaceAllLiteral(value: string, search: string): string {
  return value.split(search).join(REDACTED);
}

function runtimeSecrets(): string[] {
  const values = new Set<string>();
  for (const scope of activeScopes) {
    for (const value of scope.values()) {
      values.add(value);
    }
  }
  return [...values].sort((left, right) => right.length - left.length);
}

export function redactText(value: string): string {
  let result = value.replace(/\bPASS\s+[^\r\n]*/gi, `PASS ${REDACTED}`);
  for (const secret of runtimeSecrets()) {
    result = replaceAllLiteral(result, secret);
  }
  return result;
}

export function containsSecret(value: string): boolean {
  return runtimeSecrets().some(secret => value.includes(secret));
}

/** Recheck a streamed file if the active credentials change between pages. */
export function secretWindow(): {revision:number; maxChars:number} {
  return {revision, maxChars:runtimeSecrets()[0]?.length || 0};
}

/**
 * Filter a single bounded stream after combining packet fragments but before
 * pagination. A cut at the byte limit must not expose the start of a secret.
 */
export function redactOutput(value: string, incomplete: boolean): string {
  const clean = value.replace(/\bPASS\s+[^\r\n]*/gi, 'PASS ' + REDACTED);
  const mask = new Uint8Array(clean.length);
  let end = clean.length;
  for (const secret of runtimeSecrets()) {
    // Do not feed replacement markers back through unrelated credential
    // matches. In particular a one-character credential must not amplify output.
    for (let i = clean.indexOf(secret); i !== -1; i = clean.indexOf(secret,i+secret.length)) {
      mask.fill(1,i,i+secret.length);
    }
    if (!incomplete) continue;
    const tail = Math.max(0, clean.length - secret.length + 1);
    // Keep comparisons bounded even for very long credentials.
    const candidate = clean.indexOf(secret[0], tail);
    if (candidate < 0) continue;
    if (secret.length > 512) {
      end = Math.min(end, candidate);
      continue;
    }
    for (let i = candidate; i < end; i++) {
      if (secret.startsWith(clean.slice(i))) { end = i; break; }
    }
  }
  let result = '';
  let start = 0;
  for (let i = 0; i < end; i++) {
    if (!mask[i]) continue;
    result += clean.slice(start,i) + REDACTED;
    while (i + 1 < end && mask[i+1]) i++;
    start = i+1;
  }
  return result + clean.slice(start,end);
}

function sanitizeObject(
  value: Record<string, unknown>,
  seen: WeakMap<object, unknown>
): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  seen.set(value, copy);
  for (const [key, item] of Object.entries(value)) {
    copy[key] = isSensitiveField(key) && item !== undefined
      ? REDACTED
      : redact(item, seen);
  }
  return copy;
}

export function redact(
  value: unknown,
  seen: WeakMap<object, unknown> = new WeakMap()
): unknown {
  if (typeof value === 'string') {
    return redactText(value);
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  const existing = seen.get(value);
  if (existing !== undefined) {
    return existing;
  }
  if (value instanceof Error) {
    const copy: Record<string, unknown> = {
      name: value.name,
      message: redactText(value.message),
      stack: value.stack ? redactText(value.stack) : undefined,
    };
    seen.set(value, copy);
    for (const [key, item] of Object.entries(value)) {
      copy[key] = isSensitiveField(key)
        ? REDACTED
        : redact(item, seen);
    }
    return copy;
  }
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    value.forEach(item => copy.push(redact(item, seen)));
    return copy;
  }
  return sanitizeObject(value as Record<string, unknown>, seen);
}

export function redactedErrorMessage(error: unknown): string {
  return redactText(error instanceof Error ? error.message : String(error));
}

export class RedactionScope {
  private readonly secrets = new Set<string>();
  private disposed = false;

  constructor() {
    activeScopes.add(this);
  }

  register(value: unknown): void {
    if (
      this.disposed ||
      typeof value !== 'string' ||
      value.length === 0 ||
      this.secrets.has(value)
    ) {
      return;
    }
    if (this.secrets.size >= MAX_SECRETS_PER_SCOPE) {
      throw new Error(
        `A connection attempted to register more than ${MAX_SECRETS_PER_SCOPE} secret values.`
      );
    }
    this.secrets.add(value);
    revision++;
  }

  registerConnectionOptions(options: Record<string, unknown>): void {
    this.register(options.password);
    this.register(options.passphrase);
    const interactiveAuth = options.interactiveAuth;
    if (Array.isArray(interactiveAuth)) {
      interactiveAuth.forEach(value => this.register(value));
    }
    const hop = options.hop;
    if (Array.isArray(hop)) {
      hop.forEach(value => {
        if (value && typeof value === 'object') {
          this.registerConnectionOptions(value as Record<string, unknown>);
        }
      });
    } else if (hop && typeof hop === 'object') {
      this.registerConnectionOptions(hop as Record<string, unknown>);
    }
  }

  values(): Iterable<string> {
    return this.secrets.values();
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.secrets.size) revision++;
    this.secrets.clear();
    activeScopes.delete(this);
  }
}

export { REDACTED };
