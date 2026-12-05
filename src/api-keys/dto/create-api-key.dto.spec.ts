import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { validationExceptionFactory } from '../../app-setup';
import { CreateApiKeyDto } from './create-api-key.dto';

/** Le pipe tel que `main.ts` le monte (même fabrique d'exception). */
const pipe = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
  exceptionFactory: validationExceptionFactory,
});

const run = (body: unknown) =>
  pipe.transform(body, { type: 'body', metatype: CreateApiKeyDto });

describe('CreateApiKeyDto (V26)', () => {
  it('accepte un corps sans canSend ni purpose', async () => {
    await expect(run({ name: 'Prod' })).resolves.toMatchObject({
      name: 'Prod',
    });
  });

  it.each(['API', 'MCP'])('accepte purpose=%s', async (purpose) => {
    await expect(run({ name: 'Prod', purpose })).resolves.toMatchObject({
      purpose,
    });
  });

  it('refuse (400) un purpose hors enum', async () => {
    await expect(run({ name: 'Prod', purpose: 'ADMIN' })).rejects.toThrow(
      BadRequestException,
    );
    await expect(run({ name: 'Prod', purpose: 'mcp' })).rejects.toThrow(
      BadRequestException,
    );
  });

  it('refuse (400) un canSend qui n’est pas un booléen', async () => {
    await expect(run({ name: 'Prod', canSend: 'oui' })).rejects.toThrow(
      BadRequestException,
    );
  });

  it('accepte canSend=false', async () => {
    await expect(
      run({ name: 'Prod', canSend: false, canRead: true }),
    ).resolves.toMatchObject({ canSend: false });
  });
});
