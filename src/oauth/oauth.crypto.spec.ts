import { createHash, randomBytes } from 'node:crypto';
import {
  parseEncryptionKey,
  randomToken,
  seal,
  unseal,
  verifyPkceS256,
} from './oauth.crypto';
import {
  isAcceptableRedirectUri,
  matchesRegisteredRedirect,
  withParams,
} from './oauth-redirect';

describe('oauth.crypto', () => {
  const key = randomBytes(32);

  it('rejette une clé de chiffrement absente ou de mauvaise taille', () => {
    expect(parseEncryptionKey(undefined)).toBeNull();
    expect(parseEncryptionKey(randomBytes(16).toString('base64'))).toBeNull();
    expect(parseEncryptionKey(key.toString('base64'))).toEqual(key);
  });

  it('scelle puis descelle une clé API', () => {
    const sealed = seal('zd_live_abc', key);
    expect(sealed).not.toContain('zd_live_abc');
    expect(unseal(sealed, key)).toBe('zd_live_abc');
  });

  it('refuse une valeur altérée ou une autre clé', () => {
    const sealed = seal('zd_live_abc', key);
    const parts = sealed.split('.');
    parts[3] = Buffer.from('autre').toString('base64url');
    expect(unseal(parts.join('.'), key)).toBeNull();
    expect(unseal(sealed, randomBytes(32))).toBeNull();
    expect(unseal('n.importe.quoi', key)).toBeNull();
  });

  it('vérifie PKCE S256', () => {
    const verifier = randomToken();
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    expect(verifyPkceS256(verifier, challenge)).toBe(true);
    expect(verifyPkceS256(randomToken(), challenge)).toBe(false);
    expect(verifyPkceS256('court', challenge)).toBe(false);
  });
});

describe('oauth-redirect', () => {
  it("accepte https et la boucle locale en http, rien d'autre", () => {
    expect(
      isAcceptableRedirectUri('https://claude.ai/api/mcp/auth_callback'),
    ).toBe(true);
    expect(isAcceptableRedirectUri('http://localhost:33418/callback')).toBe(
      true,
    );
    expect(isAcceptableRedirectUri('http://127.0.0.1/callback')).toBe(true);
    expect(isAcceptableRedirectUri('http://exemple.com/callback')).toBe(false);
    expect(isAcceptableRedirectUri('https://exemple.com/cb#frag')).toBe(false);
    expect(isAcceptableRedirectUri('monapp://callback')).toBe(false);
    expect(isAcceptableRedirectUri(42)).toBe(false);
  });

  it('compare strictement, sauf le port en boucle locale', () => {
    const registered = [
      'https://claude.ai/api/mcp/auth_callback',
      'http://localhost/callback',
    ];
    expect(
      matchesRegisteredRedirect(
        'https://claude.ai/api/mcp/auth_callback',
        registered,
      ),
    ).toBe(true);
    expect(
      matchesRegisteredRedirect('https://claude.ai/api/mcp/autre', registered),
    ).toBe(false);
    expect(
      matchesRegisteredRedirect('http://localhost:51234/callback', registered),
    ).toBe(true);
    expect(
      matchesRegisteredRedirect('http://localhost:51234/autre', registered),
    ).toBe(false);
    expect(
      matchesRegisteredRedirect('http://127.0.0.1:51234/callback', registered),
    ).toBe(false);
  });

  it('ajoute des paramètres sans écraser la requête existante', () => {
    const url = withParams('https://a.test/cb?x=1', {
      code: 'c',
      state: undefined,
    });
    expect(url).toBe('https://a.test/cb?x=1&code=c');
  });
});
