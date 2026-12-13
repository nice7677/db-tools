/**
 * The letter of a shortcut chord (⌘F, ⌘C, …), lower case. With a non-Latin input source active (Korean, …)
 * `key` is not a Latin letter, so the physical key decides then; "" when the key is not a letter.
 */
export function chordLetter(e: { key: string; code: string }): string {
  if (/^[a-zA-Z]$/.test(e.key)) return e.key.toLowerCase();
  return /^Key[A-Z]$/.test(e.code) ? e.code.slice(3).toLowerCase() : "";
}
