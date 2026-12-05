import { Injectable, Logger } from '@nestjs/common';
import {
  API_KEY_PREFIX,
  extractBearerToken,
  LEGACY_RANDOM_PART_LENGTH,
  RANDOM_PART_LENGTH,
} from '../api-keys/api-key.utils';
import { SecretHashingService } from '../api-keys/secret-hashing.service';
import { SessionService } from '../auth/session.service';
import { PrismaService } from '../prisma/prisma.service';
import { TRACKER_KIND } from './rate-limit.constants';
import {
  ipIdentifier,
  readSessionToken,
  resolveApiKeyIdentifier,
  resolveResolvedUserIdentifier,
  resolveTargetEmail,
} from './rate-limit.identity';
import type { RateLimitRequest, TrackerKind } from './rate-limit.types';

/**
 * Forme d'une clé API : préfixe réel puis partie aléatoire de 43 caractères
 * (depuis E3) ou de 40 (clés antérieures, toujours acceptées par le garde).
 */
const API_KEY_SHAPE = new RegExp(
  `^${API_KEY_PREFIX}[0-9A-Za-z]{${RANDOM_PART_LENGTH}}$|^${API_KEY_PREFIX}[0-9A-Za-z]{${LEGACY_RANDOM_PART_LENGTH}}$`,
);

/**
 * Choisit l'identifiant sur lequel une requête est comptée.
 *
 * Ce service tourne dans le garde **global**, donc avant `SessionAuthGuard`
 * et `ApiKeyAuthGuard` : `request.user` et `request.apiKeyId` ne sont pas
 * encore posés. L'identité est donc reconstruite ici, à partir du cookie de
 * session (une simple lecture Redis) ou du header `Authorization`. On
 * privilégie malgré tout les valeurs déjà posées si elles existent, pour
 * rester correct si l'ordre des gardes changeait un jour.
 */
@Injectable()
export class RateLimitTrackerService {
  private readonly logger = new Logger(RateLimitTrackerService.name);

  /**
   * `prisma` et `secretHashing` ne servent qu'à rattacher une clé API à son
   * propriétaire (V25 : `POST /v1/domains` compte par utilisateur, session ou
   * clé). Optionnels : sans eux, une clé retombe sur l'IP, comme avant.
   */
  constructor(
    private readonly sessionService: SessionService,
    private readonly prisma?: PrismaService,
    private readonly secretHashing?: SecretHashingService,
  ) {}

  /**
   * Identifiant principal. Retombe toujours sur l'IP quand l'identité
   * demandée n'est pas disponible (requête anonyme sur une route protégée :
   * le garde d'authentification la rejettera juste après, mais elle doit
   * quand même être comptée).
   */
  async resolvePrimary(
    request: RateLimitRequest,
    kind: TrackerKind,
  ): Promise<string> {
    switch (kind) {
      case TRACKER_KIND.API_KEY:
        return resolveApiKeyIdentifier(request) ?? ipIdentifier(request);

      case TRACKER_KIND.USER:
        return (await this.resolveUser(request)) ?? ipIdentifier(request);

      case TRACKER_KIND.IDENTITY:
        return (
          resolveApiKeyIdentifier(request) ??
          (await this.resolveUser(request)) ??
          ipIdentifier(request)
        );

      case TRACKER_KIND.IP:
      case TRACKER_KIND.IP_AND_EMAIL:
      default:
        return ipIdentifier(request);
    }
  }

  /**
   * Identifiant secondaire, ou `undefined` quand la politique n'en prévoit
   * pas (ou que la requête ne porte pas d'email exploitable). Seules les
   * routes non authentifiées en ont un : l'IP seule ne suffit pas quand des
   * milliers d'abonnés partagent la même IP publique via le NAT opérateur,
   * et l'email seul ne suffit pas quand l'attaquant en change à chaque coup.
   */
  resolveSecondary(
    request: RateLimitRequest,
    kind: TrackerKind,
  ): string | undefined {
    return kind === TRACKER_KIND.IP_AND_EMAIL
      ? resolveTargetEmail(request)
      : undefined;
  }

  private async resolveUser(
    request: RateLimitRequest,
  ): Promise<string | undefined> {
    const alreadyResolved = resolveResolvedUserIdentifier(request);

    if (alreadyResolved) {
      return alreadyResolved;
    }

    const token = readSessionToken(request);

    if (!token) {
      return this.resolveApiKeyOwner(request);
    }

    try {
      const userId = await this.sessionService.peek(token);
      return userId ? `user:${userId}` : undefined;
    } catch (error) {
      // Redis indisponible : on ne fait pas échouer la requête pour autant,
      // le comptage retombera sur l'IP.
      this.logger.warn(
        "Résolution d'identité impossible pour la limitation de débit",
        error instanceof Error ? error.stack : String(error),
      );
      return undefined;
    }
  }

  /**
   * Propriétaire de la clé API présentée en `Authorization: Bearer`, ou
   * `undefined` (clé inconnue ou révoquée : `ApiKeyAuthGuard` la refusera juste
   * après, la requête est alors comptée sur l'IP). Une lecture indexée par
   * empreinte, la même que fait le garde d'authentification.
   */
  private async resolveApiKeyOwner(
    request: RateLimitRequest,
  ): Promise<string | undefined> {
    if (!this.prisma || !this.secretHashing) {
      return undefined;
    }

    const header = request.headers?.['authorization'];
    const key = extractBearerToken(
      typeof header === 'string' ? header : undefined,
    );

    // Sortie anticipée, avant toute lecture en base : un jeton qui n'a pas la
    // forme d'une clé Zendou ne peut correspondre à aucune ligne.
    if (!key || !API_KEY_SHAPE.test(key)) {
      return undefined;
    }

    try {
      for (const candidate of this.secretHashing.candidateHashes(key)) {
        const row = await this.prisma.apiKey.findUnique({
          where: { keyHash: candidate },
          select: { userId: true, revokedAt: true },
        });

        if (row) {
          return row.revokedAt ? undefined : `user:${row.userId}`;
        }
      }
    } catch (error) {
      this.logger.warn(
        'Résolution du propriétaire de la clé impossible pour la limitation de débit',
        error instanceof Error ? error.stack : String(error),
      );
    }

    return undefined;
  }
}
