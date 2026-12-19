/**
 * Folder ID derivation.
 *
 * Syncthing only syncs a folder between devices when both sides use the same
 * folder ID. Deriving it from the vault name means that two devices with a
 * vault of the same name agree on the ID without any manual configuration.
 */

export const FOLDER_ID_PREFIX = "obsidian-";

/**
 * Derive a stable Syncthing folder ID from an Obsidian vault name.
 * Non-ASCII names (e.g. Chinese) are kept as-is apart from whitespace, since
 * Syncthing accepts any UTF-8 folder ID.
 * @param vaultName The vault's display name.
 * @returns Folder ID such as `obsidian-my-notes`.
 */
export function deriveFolderId(vaultName: string): string {
  const slug = vaultName
    .normalize("NFC")
    .trim()
    .toLowerCase()
    .replace(/[\s/\\]+/g, "-")
    .replace(/[^\p{L}\p{N}._-]/gu, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return FOLDER_ID_PREFIX + (slug || "vault");
}

/**
 * Validate a user-supplied folder ID.
 * @param id Candidate folder ID.
 * @returns An error message, or null when valid.
 */
export function validateFolderId(id: string): string | null {
  if (!id.trim()) return "Folder ID must not be empty";
  if (id !== id.trim()) return "Folder ID must not start or end with whitespace";
  if (id.length > 128) return "Folder ID is too long";
  return null;
}
