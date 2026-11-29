import { createHash, randomBytes, timingSafeEqual } from "crypto";

export const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

/** A signing link token: 32 random bytes, URL-safe. Only its hash is stored. */
export function newToken() {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: sha256(token) };
}

export function sameHash(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Stable JSON: keys sorted, so the same event always hashes the same way. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
    .join(",")}}`;
}

export type ChainEvent = {
  envelope_id: string;
  recipient_id: string | null;
  at: string;
  kind: string;
  ip: string | null;
  user_agent: string | null;
  detail: Record<string, unknown>;
};

export const GENESIS = "0".repeat(64);

export function eventHash(prev: string, e: ChainEvent) {
  return sha256(`${prev}|${canonical(e)}`);
}

/** Re-computes the chain. Returns the index of the first broken row, or -1 if intact. */
export function verifyChain(rows: Array<ChainEvent & { prev_hash: string; hash: string }>) {
  let prev = GENESIS;
  for (let i = 0; i < rows.length; i++) {
    const { prev_hash, hash, ...e } = rows[i];
    if (prev_hash !== prev) return i;
    if (eventHash(prev, e) !== hash) return i;
    prev = hash;
  }
  return -1;
}
