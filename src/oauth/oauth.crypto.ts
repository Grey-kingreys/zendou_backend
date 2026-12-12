import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

const SEAL_VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;

/**
 * Lit `OAUTH_ENCRYPTION_KEY` (32 octets encodés en base64). Rend `null` si la
 * variable est absente ou invalide : la connexion OAuth est alors désactivée.
 */
export function parseEncryptionKey(raw: string | undefined): Buffer | null {
  if (!raw) return null;
  const key = Buffer.from(raw, 'base64');
  return key.length === 32 ? key : null;
}

/** Chiffre une clé API pour la conserver dans Redis (AES-256-GCM). */
export function seal(plaintext: string, key: Buffer): string {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [SEAL_VERSION, iv, tag, ciphertext]
    .map((part) =>
      typeof part === 'string' ? part : part.toString('base64url'),
    )
    .join('.');
}

/** Déchiffre une valeur produite par {@link seal}. Rend `null` si altérée. */
export function unseal(sealed: string, key: Buffer): string | null {
  const parts = sealed.split('.');
  if (parts.length !== 4 || parts[0] !== SEAL_VERSION) return null;
  try {
    const [, iv, tag, ciphertext] = parts.map((p) =>
      Buffer.from(p, 'base64url'),
    );
    const decipher = createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    return null;
  }
}

/** Jeton aléatoire opaque (256 bits), éventuellement préfixé. */
export function randomToken(prefix = ''): string {
  return `${prefix}${randomBytes(32).toString('base64url')}`;
}

/** Empreinte SHA-256 hexadécimale, utilisée comme clé Redis des jetons. */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Vérifie un `code_verifier` PKCE contre le `code_challenge` S256 enregistré.
 * Le verifier doit respecter la RFC 7636 (43 à 128 caractères non réservés).
 */
export function verifyPkceS256(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  const computed = Buffer.from(
    createHash('sha256').update(verifier, 'ascii').digest('base64url'),
  );
  const expected = Buffer.from(challenge);
  return (
    computed.length === expected.length && timingSafeEqual(computed, expected)
  );
}
