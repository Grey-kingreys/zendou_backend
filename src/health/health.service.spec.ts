import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { SmtpServerService } from '../smtp/smtp-server.service';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { HealthService, readBuildInfo } from './health.service';

/**
 * `ioredis` est instancié directement dans le constructeur de `HealthService`
 * (pas d'injection par jeton) : on le remplace par un double contrôlable pour
 * isoler la logique de `check()` — en particulier le repli `smtp` (B6/S10,
 * A16) — de toute connexion réseau réelle.
 */
const redisPing = jest.fn();
const redisDisconnect = jest.fn();

jest.mock('ioredis', () => {
  return jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    ping: redisPing,
    disconnect: redisDisconnect,
  }));
});

const anyVersion: unknown = expect.any(Object);

describe('HealthService — champ smtp (B6/S10, A16)', () => {
  let prisma: { $queryRaw: jest.Mock };
  let configValues: Record<string, unknown>;
  let smtpServerService: { isListening: boolean };

  async function buildService(): Promise<HealthService> {
    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        HealthService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: ConfigService,
          useValue: { get: (key: string) => configValues[key] },
        },
        { provide: SmtpServerService, useValue: smtpServerService },
      ],
    }).compile();

    return moduleRef.get(HealthService);
  }

  beforeEach(() => {
    jest.clearAllMocks();
    prisma = { $queryRaw: jest.fn().mockResolvedValue([{ '?column?': 1 }]) };
    redisPing.mockResolvedValue('PONG');
    configValues = { REDIS_URL: 'redis://localhost:6379' };
    smtpServerService = { isListening: false };
  });

  it('reports smtp: disabled and an overall ok status when SMTP_RELAY_ENABLED is absent', async () => {
    const service = await buildService();

    await expect(service.check()).resolves.toEqual({
      status: 'ok',
      db: 'ok',
      redis: 'ok',
      smtp: 'disabled',
      version: anyVersion,
    });
  });

  it('reports smtp: disabled when SMTP_RELAY_ENABLED is explicitly false', async () => {
    configValues.SMTP_RELAY_ENABLED = false;
    const service = await buildService();

    await expect(service.check()).resolves.toMatchObject({ smtp: 'disabled' });
  });

  it('reports smtp: ok when the relay is enabled and every instance is listening', async () => {
    configValues.SMTP_RELAY_ENABLED = true;
    smtpServerService.isListening = true;
    const service = await buildService();

    await expect(service.check()).resolves.toEqual({
      status: 'ok',
      db: 'ok',
      redis: 'ok',
      smtp: 'ok',
      version: anyVersion,
    });
  });

  it('reports smtp: down and flips the overall status to error when the relay is enabled but not listening', async () => {
    configValues.SMTP_RELAY_ENABLED = true;
    smtpServerService.isListening = false;
    const service = await buildService();

    await expect(service.check()).resolves.toEqual({
      status: 'error',
      db: 'ok',
      redis: 'ok',
      smtp: 'down',
      version: anyVersion,
    });
  });

  it('stays in error even when only smtp is down while db/redis are ok — a dead relay must not be masked', async () => {
    configValues.SMTP_RELAY_ENABLED = true;
    smtpServerService.isListening = false;
    prisma.$queryRaw.mockResolvedValue([{ '?column?': 1 }]);
    redisPing.mockResolvedValue('PONG');
    const service = await buildService();

    const result = await service.check();

    expect(result.status).toBe('error');
    expect(result.db).toBe('ok');
    expect(result.redis).toBe('ok');
    expect(result.smtp).toBe('down');
  });
});

describe('readBuildInfo', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'build-info-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function write(content: string): string {
    const file = path.join(dir, 'build-info.json');
    writeFileSync(file, content);
    return file;
  }

  it('reprend commit et builtAt d un fichier valide', () => {
    const file = write(
      JSON.stringify({ commit: 'abc123', builtAt: '2026-01-02T03:04:05.000Z' }),
    );

    expect(readBuildInfo(file)).toEqual({
      commit: 'abc123',
      builtAt: '2026-01-02T03:04:05.000Z',
    });
  });

  it('accepte commit null', () => {
    const file = write(
      JSON.stringify({ commit: null, builtAt: '2026-01-02T03:04:05.000Z' }),
    );

    expect(readBuildInfo(file)).toEqual({
      commit: null,
      builtAt: '2026-01-02T03:04:05.000Z',
    });
  });

  it('renvoie null/null si le fichier est absent', () => {
    expect(readBuildInfo(path.join(dir, 'absent.json'))).toEqual({
      commit: null,
      builtAt: null,
    });
  });

  it('renvoie null/null si le JSON est invalide', () => {
    expect(readBuildInfo(write('{pas du json'))).toEqual({
      commit: null,
      builtAt: null,
    });
  });

  it('renvoie null/null si le JSON n est pas un objet', () => {
    expect(readBuildInfo(write('null'))).toEqual({
      commit: null,
      builtAt: null,
    });
    expect(readBuildInfo(write('"texte"'))).toEqual({
      commit: null,
      builtAt: null,
    });
  });

  it('renvoie null pour les champs de mauvais type ou commit vide', () => {
    expect(
      readBuildInfo(write(JSON.stringify({ commit: 42, builtAt: {} }))),
    ).toEqual({
      commit: null,
      builtAt: null,
    });
    expect(
      readBuildInfo(write(JSON.stringify({ commit: '', builtAt: 'x' }))),
    ).toEqual({ commit: null, builtAt: 'x' });
  });
});

describe('HealthService — champ version', () => {
  it('expose startedAt comme date ISO valide et commit/builtAt', async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [
        HealthService,
        {
          provide: PrismaService,
          useValue: { $queryRaw: jest.fn().mockResolvedValue([1]) },
        },
        {
          provide: ConfigService,
          useValue: { get: () => 'redis://localhost:6379' },
        },
        { provide: SmtpServerService, useValue: { isListening: false } },
      ],
    }).compile();
    redisPing.mockResolvedValue('PONG');

    const { version } = await moduleRef.get(HealthService).check();

    expect(new Date(version.startedAt).toISOString()).toBe(version.startedAt);
    expect(Date.parse(version.startedAt)).toBeLessThanOrEqual(Date.now());
    // Pas de dist/build-info.json en test : valeurs null, sans exception.
    expect(version.commit).toBeNull();
    expect(version.builtAt).toBeNull();
  });
});
