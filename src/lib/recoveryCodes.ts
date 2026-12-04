// Recovery codes for admin sign-in (plan section 12.6a). A code is 10 characters
// from an alphabet without look-alikes (about 50 bits), shown as XXXXX-XXXXX.
// Only a keyed hash is stored. The key comes from the service key, so a copy of
// the database alone cannot be used to check guesses.

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const RECOVERY_CODE_COUNT = 8;

export function makeCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  let s = '';
  for (const b of bytes) s += ALPHABET[b % ALPHABET.length];
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}

/** Upper-case, no dashes or spaces, so typing it either way works. */
export function normalizeCode(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export async function hashCode(code: string, adminId: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(`recovery-codes:${secret}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${adminId}:${normalizeCode(code)}`));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
