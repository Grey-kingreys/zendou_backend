import { Inject, Logger, Module, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { ApiKeysModule } from '../api-keys';
import { AuthModule } from '../auth';
import { OAuthConsentController } from './oauth-consent.controller';
import { OAuthController } from './oauth.controller';
import { OAuthConfig } from './oauth.config';
import { OAUTH_REDIS } from './oauth.constants';
import { OAuthService } from './oauth.service';
import { OAuthStore } from './oauth.store';
import { WellKnownController } from './well-known.controller';

/**
 * Connexion OAuth du serveur MCP distant, pour les applications Claude qui ne
 * savent pas envoyer de clé API statique. Désactivée tant que
 * `OAUTH_ENCRYPTION_KEY` n'est pas renseignée.
 *
 * Redis : un client propre, sur le modèle des autres modules. La persistance
 * de Redis compte ici : la perdre déconnecte tous les clients OAuth, qui
 * devront refaire le consentement.
 */
@Module({
  imports: [AuthModule, ApiKeysModule],
  controllers: [WellKnownController, OAuthController, OAuthConsentController],
  providers: [
    {
      provide: OAUTH_REDIS,
      inject: [ConfigService],
      useFactory: (configService: ConfigService): Redis => {
        const logger = new Logger('OAuthStore');
        const client = new Redis(configService.get<string>('REDIS_URL')!, {
          lazyConnect: true,
        });
        client.on('error', (error: Error) => {
          logger.error('Redis OAuth store error', error);
        });
        return client;
      },
    },
    OAuthConfig,
    OAuthStore,
    OAuthService,
  ],
  exports: [OAuthConfig, OAuthService],
})
export class OAuthModule implements OnModuleDestroy {
  constructor(@Inject(OAUTH_REDIS) private readonly redis: Redis) {}

  onModuleDestroy(): void {
    this.redis.disconnect();
  }
}
