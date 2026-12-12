import { BadRequestException } from '@nestjs/common';
import { API_KEY_NO_PERMISSION_MESSAGE } from '../api-keys/api-keys.constants';
import { OAuthConfig } from './oauth.config';
import { OAuthService } from './oauth.service';
import { OAuthStore } from './oauth.store';
import type { ApiKeysService } from '../api-keys';
import type { PrismaService } from '../prisma/prisma.service';

const KEY = Buffer.alloc(32, 7);
const CLIENT = {
  clientName: 'Claude',
  redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
  createdAt: '2026-01-01T00:00:00.000Z',
};
const REQUEST = {
  clientId: 'zd_cli_1',
  redirectUri: 'https://claude.ai/api/mcp/auth_callback',
  state: 's',
  codeChallenge: 'x'.repeat(43),
  scopes: ['zendou:read'],
  createdAt: '2026-01-01T00:00:00.000Z',
};
const ALL_OFF = { canRead: false, canSend: false, canManageDomains: false };

function setup() {
  const store = {
    saveClient: jest.fn().mockResolvedValue(undefined),
    getClient: jest.fn().mockResolvedValue(CLIENT),
    touchClient: jest.fn().mockResolvedValue(undefined),
    getRequest: jest.fn().mockResolvedValue(REQUEST),
    takeRequest: jest.fn().mockResolvedValue(REQUEST),
    saveCode: jest.fn().mockResolvedValue(undefined),
    takeRefresh: jest.fn(),
    saveTokens: jest.fn().mockResolvedValue(undefined),
  };
  const apiKeys = {
    create: jest.fn().mockResolvedValue({ id: 'k1', key: 'zd_live_abc' }),
  };
  const prisma = {
    apiKey: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ revokedAt: null, rotatedAt: null }),
    },
  };
  const config = {
    encryptionKey: KEY,
    issuer: 'https://api.zendou.app',
    resource: 'https://api.zendou.app/mcp',
    consentPageUrl: (id: string) => `https://app/consent?r=${id}`,
  } as unknown as OAuthConfig;
  const service = new OAuthService(
    config,
    store as unknown as OAuthStore,
    apiKeys as unknown as ApiKeysService,
    prisma as unknown as PrismaService,
  );
  return { service, store, apiKeys, prisma };
}

describe('OAuthService', () => {
  describe('approve', () => {
    it('refuse sans permission AVANT de consommer la demande', async () => {
      const { service, store, apiKeys } = setup();
      await expect(service.approve('u1', 'req1', ALL_OFF)).rejects.toThrow(
        new BadRequestException(API_KEY_NO_PERMISSION_MESSAGE),
      );
      expect(store.takeRequest).not.toHaveBeenCalled();
      expect(apiKeys.create).not.toHaveBeenCalled();
      expect(store.touchClient).not.toHaveBeenCalled();
      // La demande reste lisible ensuite.
      await expect(service.describeRequest('req1')).resolves.toMatchObject({
        clientName: 'Claude',
      });
    });

    it('prolonge le client après une clé créée', async () => {
      const { service, store } = setup();
      await service.approve('u1', 'req1', { ...ALL_OFF, canRead: true });
      expect(store.touchClient).toHaveBeenCalledWith('zd_cli_1');
    });

    it('ne prolonge pas le client si la création de clé échoue', async () => {
      const { service, store, apiKeys } = setup();
      apiKeys.create.mockRejectedValue(new Error('boom'));
      await expect(
        service.approve('u1', 'req1', { ...ALL_OFF, canRead: true }),
      ).rejects.toThrow('boom');
      expect(store.touchClient).not.toHaveBeenCalled();
    });
  });

  describe('register', () => {
    it('enregistre le client dans le store', async () => {
      const { service, store } = setup();
      const res = await service.register({
        redirect_uris: ['https://claude.ai/cb'],
      });
      expect(store.saveClient).toHaveBeenCalledWith(
        res.client_id,
        expect.objectContaining({ redirectUris: ['https://claude.ai/cb'] }),
      );
      expect(store.touchClient).not.toHaveBeenCalled();
    });
  });

  describe('refresh', () => {
    const GRANT = {
      clientId: 'zd_cli_1',
      sealedKey: 's',
      apiKeyId: 'k1',
      scopes: ['zendou:read'],
      grantedAt: '2026-01-01T00:00:00.000Z',
    };

    it('prolonge le client après un rafraîchissement réussi', async () => {
      const { service, store } = setup();
      store.takeRefresh.mockResolvedValue(GRANT);
      await service.token({
        grant_type: 'refresh_token',
        refresh_token: 'zd_ort_x',
      });
      expect(store.touchClient).toHaveBeenCalledWith('zd_cli_1');
    });

    it('ne prolonge pas le client si le rafraîchissement échoue', async () => {
      const { service, store, prisma } = setup();
      store.takeRefresh.mockResolvedValue(GRANT);
      prisma.apiKey.findUnique.mockResolvedValue({
        revokedAt: new Date(),
        rotatedAt: null,
      });
      await expect(
        service.token({
          grant_type: 'refresh_token',
          refresh_token: 'zd_ort_x',
        }),
      ).rejects.toMatchObject({ error: 'invalid_grant' });
      expect(store.touchClient).not.toHaveBeenCalled();
    });
  });

  describe('describeRequest', () => {
    it('signale un client vérifié ou non', async () => {
      const { service, store } = setup();
      await expect(service.describeRequest('r')).resolves.toMatchObject({
        verifiedClient: true,
      });
      store.getClient.mockResolvedValue({
        ...CLIENT,
        redirectUris: ['https://evil.example/cb'],
      });
      await expect(service.describeRequest('r')).resolves.toMatchObject({
        verifiedClient: false,
      });
    });
  });
});
