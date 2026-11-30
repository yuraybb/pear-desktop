import { safeStorage } from 'electron';

const ENCRYPTED_PREFIX = 'safe:';

/**
 * Encrypts a secret for storing it inside the plugin config. The config is
 * exposed to the renderer process, so access/refresh tokens should never be
 * written there as plain text.
 */
export const encryptSecret = async (value: string): Promise<string> => {
  if (!value) return '';

  try {
    if (await safeStorage.isAsyncEncryptionAvailable()) {
      const encrypted = await safeStorage.encryptStringAsync(value);
      return `${ENCRYPTED_PREFIX}${encrypted.toString('base64')}`;
    }
  } catch {
    // Fall back to plain text below. This can happen on Linux when no
    // keyring is available.
  }

  return value;
};

export const decryptSecret = async (value: string): Promise<string> => {
  if (!value) return '';

  if (!value.startsWith(ENCRYPTED_PREFIX)) {
    // Backwards compatibility with manually pasted tokens.
    return value;
  }

  try {
    const encoded = value.slice(ENCRYPTED_PREFIX.length);
    const buffer = Buffer.from(encoded, 'base64');
    let decrypted = await safeStorage.decryptStringAsync(buffer);

    // Electron can ask for a re-encrypt when the OS key has rotated.
    if (decrypted.shouldReEncrypt) {
      decrypted = await safeStorage.decryptStringAsync(buffer);
    }

    return decrypted.result;
  } catch {
    return '';
  }
};
