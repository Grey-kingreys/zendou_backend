import { isVerifiedClient } from './oauth-redirect';

describe('isVerifiedClient', () => {
  it.each([
    ['claude.ai', ['https://claude.ai/api/mcp/auth_callback'], true],
    ['claude.com', ['https://claude.com/api/mcp/auth_callback'], true],
    ['boucle locale', ['http://localhost:54321/callback'], true],
    [
      'claude.ai + boucle locale',
      ['https://claude.ai/cb', 'http://127.0.0.1/cb'],
      true,
    ],
    ['sous-domaine de claude.ai', ['https://evil.claude.ai/cb'], false],
    ['claude.ai en sous-domaine', ['https://claude.ai.evil.com/cb'], false],
    ['claude.ai avec un port', ['https://claude.ai:8443/cb'], false],
    ['autre hôte https', ['https://example.com/cb'], false],
    [
      'claude.ai + autre hôte',
      ['https://claude.ai/cb', 'https://example.com/cb'],
      false,
    ],
  ])('%s', (_label, uris, expected) => {
    expect(isVerifiedClient(uris)).toBe(expected);
  });
});
