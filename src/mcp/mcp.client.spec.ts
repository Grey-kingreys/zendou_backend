import { checkApiUrl, normalizeApiUrl, ZendouClient, ZendouError } from './mcp.client';
import { describeError, formatDomainCheck } from './mcp.format';

const KEY = 'zd_live_testkey1234567890';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('mcp.client', () => {
  it('normalise l’URL de base (slash final et /v1)', () => {
    expect(normalizeApiUrl('http://127.0.0.1:4000/v1/')).toBe(
      'http://127.0.0.1:4000',
    );
  });

  it('refuse http:// hors boucle locale', () => {
    expect(checkApiUrl('http://127.0.0.1:4000')).toBeUndefined();
    expect(checkApiUrl('https://api.zendou.app')).toBeUndefined();
    expect(checkApiUrl('http://api.zendou.app')).toBeDefined();
  });

  it('envoie la clé, le User-Agent et X-Forwarded-For', async () => {
    const fetchImpl = jest.fn(() =>
      Promise.resolve(jsonResponse(200, { balance: 3 })),
    );
    const client = new ZendouClient({
      apiKey: KEY,
      apiUrl: 'http://127.0.0.1:4000',
      userAgent: 'zendou-mcp-http/test',
      forwardedFor: '203.0.113.7',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(
      client.request('GET', '/v1/billing/balance'),
    ).resolves.toEqual({ balance: 3 });

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      URL,
      RequestInit,
    ];
    expect(url.toString()).toBe('http://127.0.0.1:4000/v1/billing/balance');
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(headers['X-Forwarded-For']).toBe('203.0.113.7');
  });

  it('transforme une erreur API en ZendouError sans jamais exposer la clé', async () => {
    const fetchImpl = jest.fn(() =>
      Promise.resolve(
        jsonResponse(403, { message: `Clé ${KEY} sans lecture`, errors: [] }),
      ),
    );
    const client = new ZendouClient({
      apiKey: KEY,
      apiUrl: 'http://127.0.0.1:4000',
      userAgent: 'test',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const err = await client.request('GET', '/v1/domains').catch((e) => e);
    expect(err).toBeInstanceOf(ZendouError);
    expect((err as ZendouError).status).toBe(403);
    expect((err as ZendouError).message).not.toContain(KEY);
  });
});

describe('mcp.format', () => {
  it('décrit un 401 en renvoyant vers l’en-tête Authorization', () => {
    const text = describeError(new ZendouError('Clé invalide', 401));
    expect(text).toContain('HTTP 401');
    expect(text).toContain('Authorization');
  });

  it('dit quand un domaine est vérifié', () => {
    expect(formatDomainCheck({ id: 'd1', status: 'VERIFIED' })).toContain(
      'Le domaine est vérifié',
    );
  });
});
