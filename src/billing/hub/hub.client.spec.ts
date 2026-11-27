import type { ConfigService } from '@nestjs/config';
import { HubApiError, HubClient, HubUnavailableError } from './hub.client';

const APP_KEY = 'cle-hub-secrete';

function client(config: Record<string, string | undefined> = {}): HubClient {
  const values: Record<string, string | undefined> = {
    DJOMY_HUB_BASE_URL: 'http://hub.test/',
    DJOMY_HUB_APP_KEY: APP_KEY,
    ...config,
  };
  return new HubClient({
    get: (name: string) => values[name],
  } as unknown as ConfigService);
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const PAYMENT = {
  hub_payment_id: 'pay_1',
  app_reference: 'ord1',
  status: 'PENDING',
  amount: 50_000,
  currency: 'GNF',
  method: 'OM',
  otp_required: false,
  redirect_url: null,
};

describe('HubClient', () => {
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    fetchMock = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    fetchMock.mockRestore();
  });

  it('crée un paiement avec X-App-Key, en JSON, avec un délai', async () => {
    fetchMock.mockResolvedValue(jsonResponse(201, PAYMENT));

    const result = await client().createPayment({
      app_reference: 'ord1',
      amount: 50_000,
      method: 'OM',
      payer_identifier: '620000000',
      description: 'Pack Starter, 15000 crédits',
      return_url: 'https://zendou.app/r',
      cancel_url: 'https://zendou.app/r?annule=1',
      metadata: { orderId: 'ord1', packId: 'starter' },
    });

    expect(result).toEqual(PAYMENT);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://hub.test/v1/payments');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      'X-App-Key': APP_KEY,
      'Content-Type': 'application/json',
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(init.body as string)).toMatchObject({ amount: 50_000 });
  });

  it.each([
    [
      'getPayment',
      (c: HubClient) => c.getPayment('pay/1'),
      'GET',
      '/v1/payments/pay%2F1',
    ],
    [
      'getPaymentByReference',
      (c: HubClient) => c.getPaymentByReference('ord1'),
      'GET',
      '/v1/payments/by-reference/ord1',
    ],
    [
      'confirmOtp',
      (c: HubClient) => c.confirmOtp('pay_1', '1234'),
      'POST',
      '/v1/payments/pay_1/otp',
    ],
    [
      'retryPayment',
      (c: HubClient) =>
        c.retryPayment('pay_1', {
          description: 'd',
          return_url: 'https://zendou.app/r',
          cancel_url: 'https://zendou.app/r?annule=1',
        }),
      'POST',
      '/v1/payments/pay_1/retry',
    ],
  ])('%s appelle la bonne route', async (_name, call, method, path) => {
    fetchMock.mockResolvedValue(jsonResponse(200, PAYMENT));

    await call(client());

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`http://hub.test${path}`);
    expect(init.method).toBe(method);
  });

  it('traduit une erreur du hub en HubApiError (statut, code, details)', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(409, {
        error: {
          code: 'RETRY_LOCKED',
          message: 'Retry after ...',
          details: { retry_after: '2026-11-27T10:10:00.000Z' },
        },
      }),
    );

    const error = (await client()
      .retryPayment('pay_1', {
        description: 'd',
        return_url: 'https://zendou.app/r',
        cancel_url: 'https://zendou.app/r?annule=1',
      })
      .catch((caught: unknown) => caught)) as HubApiError;

    expect(error).toBeInstanceOf(HubApiError);
    expect(error.status).toBe(409);
    expect(error.code).toBe('RETRY_LOCKED');
    expect(error.details).toEqual({ retry_after: '2026-11-27T10:10:00.000Z' });
  });

  it('erreur sans corps lisible : code HTTP_<statut>', async () => {
    fetchMock.mockResolvedValue(new Response('<html>', { status: 502 }));

    const error = (await client()
      .getPayment('pay_1')
      .catch((caught: unknown) => caught)) as HubApiError;

    expect(error).toBeInstanceOf(HubApiError);
    expect(error.code).toBe('HTTP_502');
  });

  it('réseau ou délai dépassé : HubUnavailableError, sans la clé dans le message', async () => {
    fetchMock.mockRejectedValue(new DOMException('timeout', 'TimeoutError'));

    const error = (await client()
      .getPayment('pay_1')
      .catch((caught: unknown) => caught)) as Error;

    expect(error).toBeInstanceOf(HubUnavailableError);
    expect(error.message).not.toContain(APP_KEY);
  });

  it('2xx sans hub_payment_id : HubUnavailableError', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { status: 'PENDING' }));

    await expect(client().getPayment('pay_1')).rejects.toBeInstanceOf(
      HubUnavailableError,
    );
  });

  it('non configuré : HubUnavailableError sans appel réseau', async () => {
    await expect(
      client({ DJOMY_HUB_APP_KEY: undefined }).getPayment('pay_1'),
    ).rejects.toBeInstanceOf(HubUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
