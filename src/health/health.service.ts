import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import Redis from 'ioredis';
import { PrismaService } from '../prisma/prisma.service';
import { SmtpServerService } from '../smtp/smtp-server.service';

export interface HealthStatus {
  status: 'ok' | 'error';
  db: 'ok' | 'down';
  redis: 'ok' | 'down';
  smtp: 'ok' | 'down' | 'disabled';
  version: HealthVersion;
}

export interface BuildInfo {
  commit: string | null;
  builtAt: string | null;
}

export interface HealthVersion extends BuildInfo {
  startedAt: string;
}

/**
 * Lit `build-info.json` (écrit par le Dockerfile dans `dist/`). Ne lève
 * jamais : fichier absent, illisible, JSON invalide ou champs de mauvais type
 * donnent `null` (cas normal en dev, où le fichier n'existe pas).
 */
export function readBuildInfo(filePath: string): BuildInfo {
  const empty: BuildInfo = { commit: null, builtAt: null };
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return empty;
    const { commit, builtAt } = parsed as Record<string, unknown>;
    return {
      commit: typeof commit === 'string' && commit !== '' ? commit : null,
      builtAt: typeof builtAt === 'string' ? builtAt : null,
    };
  } catch {
    return empty;
  }
}

// Depuis dist/health/health.service.js : dist/build-info.json.
const BUILD_INFO_PATH = path.join(__dirname, '..', 'build-info.json');

@Injectable()
export class HealthService implements OnModuleDestroy {
  private readonly logger = new Logger(HealthService.name);
  private readonly redisClient: Redis;
  private readonly version: HealthVersion;

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly smtpServerService: SmtpServerService,
  ) {
    this.version = {
      ...readBuildInfo(BUILD_INFO_PATH),
      startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
    };
    this.redisClient = new Redis(configService.get<string>('REDIS_URL')!, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
    });
    this.redisClient.on('error', (error) => {
      this.logger.error('Redis connection error', error);
    });
  }

  onModuleDestroy(): void {
    this.redisClient.disconnect();
  }

  async check(): Promise<HealthStatus> {
    const [db, redis] = await Promise.all([this.checkDb(), this.checkRedis()]);
    const smtp = this.checkSmtp();

    // `disabled` n'est pas une panne (§6, A16) : seul `down` — le relais
    // activé mais silencieusement mort — doit faire basculer `/health` en
    // erreur, exactement comme `db`/`redis`.
    const status =
      db === 'ok' && redis === 'ok' && smtp !== 'down' ? 'ok' : 'error';

    return { status, db, redis, smtp, version: this.version };
  }

  private async checkDb(): Promise<'ok' | 'down'> {
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      return 'ok';
    } catch (error) {
      this.logger.error('Database health check failed', error as Error);
      return 'down';
    }
  }

  private async checkRedis(): Promise<'ok' | 'down'> {
    try {
      const pong = await this.redisClient.ping();
      return pong === 'PONG' ? 'ok' : 'down';
    } catch (error) {
      this.logger.error('Redis health check failed', error as Error);
      return 'down';
    }
  }

  /**
   * `disabled` quand `SMTP_RELAY_ENABLED` est faux — état par défaut de tous
   * les environnements, y compris production (B6/S10, A16) : ce n'est pas une
   * panne, `SmtpServerService` n'a même pas tenté d'ouvrir de port.
   *
   * `SMTP_RELAY_ENABLED` est relu ici plutôt que déduit de
   * `SmtpServerService.isListening` : le relais peut être activé sans qu'une
   * seule instance ait jamais démarré (échec précoce), et cette variable est
   * la même source de vérité que celle qui gouverne `onModuleInit`.
   */
  private checkSmtp(): 'ok' | 'down' | 'disabled' {
    if (!this.configService.get<boolean>('SMTP_RELAY_ENABLED')) {
      return 'disabled';
    }

    return this.smtpServerService.isListening ? 'ok' : 'down';
  }
}
