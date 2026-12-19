/**
 * Syncthing device ID helpers.
 *
 * A device ID is the base32 SHA-256 of the device certificate (52 chars),
 * split into four 13-char chunks, each followed by a Luhn-mod-32 check
 * character, then grouped by 7 with dashes:
 * `XXXXXXX-XXXXXXX-XXXXXXX-XXXXXXX-XXXXXXX-XXXXXXX-XXXXXXX-XXXXXXX`.
 */

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/**
 * Compute the Luhn mod 32 check character exactly as Syncthing does
 * (lib/protocol/luhn.go: the factor starts at 1 on the leftmost character).
 * @param s Base32 chunk (13 characters).
 * @returns The check character.
 */
function luhn32(s: string): string {
  let factor = 1;
  let sum = 0;
  const n = 32;
  for (const ch of s) {
    const codepoint = BASE32.indexOf(ch);
    if (codepoint < 0) throw new Error(`invalid base32 character "${ch}"`);
    let addend = factor * codepoint;
    factor = factor === 2 ? 1 : 2;
    addend = Math.floor(addend / n) + (addend % n);
    sum += addend;
  }
  const remainder = sum % n;
  return BASE32[(n - remainder) % n];
}

/**
 * Normalize user input into the canonical dashed device ID format.
 * Accepts lowercase, spaces and missing/extra dashes. Like Syncthing, the
 * commonly-confused characters 0/1/8 are mapped to O/I/B.
 * @param input Raw text typed or pasted by the user.
 * @returns Canonical device ID, or null when the input is not a valid ID.
 */
export function normalizeDeviceId(input: string): string | null {
  const compact = input
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/0/g, "O")
    .replace(/1/g, "I")
    .replace(/8/g, "B");
  if (compact.length !== 56 || /[^A-Z2-7]/.test(compact)) return null;
  for (let i = 0; i < 4; i++) {
    const chunk = compact.slice(i * 14, i * 14 + 13);
    const check = compact[i * 14 + 13];
    if (luhn32(chunk) !== check) return null;
  }
  return compact.match(/.{7}/g)!.join("-");
}

/**
 * Short, human-friendly form of a device ID (first group), as Syncthing's GUI shows.
 * @param id Canonical device ID.
 * @returns The first 7 characters.
 */
export function shortDeviceId(id: string): string {
  return id.slice(0, 7);
}
