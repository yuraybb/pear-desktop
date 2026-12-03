import { safeStorage } from 'electron';

import { log } from './utils';

const ENCRYPTED_PREFIX = 'safe:';

/** Thrown when the OS cannot encrypt secrets, so nothing is stored as text. */
export class SecureStorageUnavailableError extends Error {
  constructor() {
    super('OS secure storage is not available');
    this.name = 'SecureStorageUnavailableError';
  }
}

export const isSecureStorageAvailable = async (): Promise<boolean> => {
  try {
    return await safeStorage.isAsyncEncryptionAvailable();
  } catch {
    return false;
  }
};

/**
 * Encrypts a secret for storing it inside the plugin config. The config is
 * exposed to the renderer process, so access/refresh tokens should never be
 * written there as plain text. Throws instead of falling back to plain text
 * when the OS has no secure storage (for example Linux without a keyring).
 */
export const encryptSecret = async (value: string): Promise<string> => {
  if (!value) return '';

  if (!(await isSecureStorageAvailable())) {
    throw new SecureStorageUnavailableError();
  }

  const encrypted = await safeStorage.encryptStringAsync(value);
  return `${ENCRYPTED_PREFIX}${encrypted.toString('base64')}`;
};

export interface DecryptedSecret {
  value: string;
  /** New encrypted value when the OS key was rotated. */
  reencrypted?: string;
}

export const decryptSecretWithRefresh = async (
  value: string,
): Promise<DecryptedSecret> => {
  if (!value) return { value: '' };

  if (!value.startsWith(ENCRYPTED_PREFIX)) {
    // Plain text from older builds, removed by the startup migration.
    return { value };
  }

  try {
    const encoded = value.slice(ENCRYPTED_PREFIX.length);
    const buffer = Buffer.from(encoded, 'base64');
    let decrypted = await safeStorage.decryptStringAsync(buffer);

    // Electron can ask for a re-encrypt when the OS key has rotated.
    if (decrypted.shouldReEncrypt) {
      decrypted = await safeStorage.decryptStringAsync(buffer);

      try {
        const reencrypted = await encryptSecret(decrypted.result);
        if (reencrypted.startsWith(ENCRYPTED_PREFIX)) {
          return { value: decrypted.result, reencrypted };
        }
      } catch {
        // Keep using the old value; it is re-encrypted on the next login.
      }
    }

    return { value: decrypted.result };
  } catch (error) {
    log('Failed to decrypt a stored secret:', error);
    return { value: '' };
  }
};

export const decryptSecret = async (value: string): Promise<string> =>
  (await decryptSecretWithRefresh(value)).value;
