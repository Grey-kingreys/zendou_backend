import { createHmac, timingSafeEqual } from 'crypto';
import { HUB_SIGNATURE_PREFIX } from './hub.constants';

/**
 * Forme hexadécimale paire : `Buffer.from(hex, 'hex')` ignorerait en silence
 * un caractère final isolé ou non hexadécimal.
 */
const SIGNATURE_HEX = /^(?:[0-9a-f]{2})+$/i;

/**
 * Vérifie `X-Hub-Signature` (`v1=<hex>`) : HMAC-SHA256 du corps brut, avec le
 * secret de signature entier pour clé (contrat du hub, §Notifications).
 * Comparaison en temps constant, après contrôle de forme et de longueur
 * (`timingSafeEqual` jette sur deux longueurs différentes).
 */
export function isValidHubSignature(
  rawBody: Buffer,
  header: string | undefined,
  secret: string,
): boolean {
  if (typeof header !== 'string' || !header.startsWith(HUB_SIGNATURE_PREFIX)) {
    return false;
  }

  const hex = header.slice(HUB_SIGNATURE_PREFIX.length);
  if (!SIGNATURE_HEX.test(hex)) {
    return false;
  }

  const received = Buffer.from(hex, 'hex');
  const expected = createHmac('sha256', secret).update(rawBody).digest();

  return (
    received.length === expected.length && timingSafeEqual(received, expected)
  );
}
