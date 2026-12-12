import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import { OAUTH_REDIS, OAUTH_TTL } from './oauth.constants';
import { sha256Hex } from './oauth.crypto';

/** Client enregistré par DCR (RFC 7591). */
export interface OAuthClient {
  clientName: string;
  redirectUris: string[];
  createdAt: string;
}

/** Demande d'autorisation en attente du consentement de l'utilisateur. */
export interface PendingRequest {
  clientId: string;
  redirectUri: string;
  state?: string;
  codeChallenge: string;
  scopes: string[];
  createdAt: string;
}

/** Ce qu'un code ou un jeton donne : la clé API scellée et son contexte. */
export interface Grant {
  clientId: string;
  sealedKey: string;
  apiKeyId: string;
  scopes: string[];
  /** Date du consentement, comparée à `rotatedAt` de la clé au rafraîchissement. */
  grantedAt: string;
}

export interface CodeRecord extends Grant {
  redirectUri: string;
  codeChallenge: string;
}

const key = {
  client: (id: string) => `oauth:client:${id}`,
  request: (id: string) => `oauth:req:${id}`,
  code: (code: string) => `oauth:code:${sha256Hex(code)}`,
  access: (token: string) => `oauth:at:${sha256Hex(token)}`,
  refresh: (token: string) => `oauth:rt:${sha256Hex(token)}`,
};

/**
 * Stockage Redis de l'état OAuth. Codes et jetons sont rangés sous leur
 * empreinte SHA-256 : une fuite de Redis ne livre aucun jeton utilisable, et
 * la clé API qu'ils portent est en plus chiffrée (`OAUTH_ENCRYPTION_KEY`).
 *
 * Les lectures à usage unique (demande, code, jeton de rafraîchissement)
 * passent par `GETDEL` (Redis 6.2 ou plus) : deux échanges concurrents du même
 * code ne peuvent pas réussir tous les deux.
 */
@Injectable()
export class OAuthStore {
  constructor(@Inject(OAUTH_REDIS) private readonly redis: Redis) {}

  private async putJson(k: string, value: unknown, ttl: number): Promise<void> {
    await this.redis.set(k, JSON.stringify(value), 'EX', ttl);
  }

  private static parse<T>(raw: string | null): T | null {
    if (!raw) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  async saveClient(id: string, client: OAuthClient): Promise<void> {
    await this.putJson(key.client(id), client, OAUTH_TTL.CLIENT_PENDING);
  }

  async getClient(id: string): Promise<OAuthClient | null> {
    return OAuthStore.parse<OAuthClient>(await this.redis.get(key.client(id)));
  }

  /** Un consentement a abouti : le client vit désormais `OAUTH_TTL.CLIENT`. */
  async touchClient(id: string): Promise<void> {
    await this.redis.expire(key.client(id), OAUTH_TTL.CLIENT);
  }

  async saveRequest(id: string, request: PendingRequest): Promise<void> {
    await this.putJson(key.request(id), request, OAUTH_TTL.REQUEST);
  }

  async getRequest(id: string): Promise<PendingRequest | null> {
    return OAuthStore.parse(await this.redis.get(key.request(id)));
  }

  async takeRequest(id: string): Promise<PendingRequest | null> {
    return OAuthStore.parse(await this.redis.getdel(key.request(id)));
  }

  async saveCode(code: string, record: CodeRecord): Promise<void> {
    await this.putJson(key.code(code), record, OAUTH_TTL.CODE);
  }

  async takeCode(code: string): Promise<CodeRecord | null> {
    return OAuthStore.parse(await this.redis.getdel(key.code(code)));
  }

  async saveTokens(
    access: string,
    refresh: string,
    grant: Grant,
  ): Promise<void> {
    await this.redis
      .multi()
      .set(
        key.access(access),
        JSON.stringify(grant),
        'EX',
        OAUTH_TTL.ACCESS_TOKEN,
      )
      .set(
        key.refresh(refresh),
        JSON.stringify(grant),
        'EX',
        OAUTH_TTL.REFRESH_TOKEN,
      )
      .exec();
  }

  async getAccess(token: string): Promise<Grant | null> {
    return OAuthStore.parse(await this.redis.get(key.access(token)));
  }

  async takeRefresh(token: string): Promise<Grant | null> {
    return OAuthStore.parse(await this.redis.getdel(key.refresh(token)));
  }
}
