import type Redis from 'ioredis';
import { OAUTH_TTL } from './oauth.constants';
import { OAuthStore } from './oauth.store';

function makeStore() {
  const redis = {
    set: jest.fn().mockResolvedValue('OK'),
    get: jest
      .fn()
      .mockResolvedValue(
        JSON.stringify({ clientName: 'c', redirectUris: [], createdAt: 'x' }),
      ),
    expire: jest.fn().mockResolvedValue(1),
  };
  return { redis, store: new OAuthStore(redis as unknown as Redis) };
}

describe('OAuthStore (durée de vie des clients)', () => {
  it("enregistre un client pour 24 h tant qu'aucun consentement n'a abouti", async () => {
    const { redis, store } = makeStore();
    await store.saveClient('id', {
      clientName: 'c',
      redirectUris: [],
      createdAt: 'x',
    });
    expect(redis.set).toHaveBeenCalledWith(
      'oauth:client:id',
      expect.any(String),
      'EX',
      24 * 3600,
    );
    expect(OAUTH_TTL.CLIENT_PENDING).toBe(24 * 3600);
  });

  it('getClient ne prolonge plus la durée de vie', async () => {
    const { redis, store } = makeStore();
    await expect(store.getClient('id')).resolves.toMatchObject({
      clientName: 'c',
    });
    expect(redis.expire).not.toHaveBeenCalled();
  });

  it('touchClient porte la durée de vie à 180 jours', async () => {
    const { redis, store } = makeStore();
    await store.touchClient('id');
    expect(redis.expire).toHaveBeenCalledWith(
      'oauth:client:id',
      180 * 24 * 3600,
    );
  });
});
