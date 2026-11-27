import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HUB_READ_TIMEOUT_MS, HUB_WRITE_TIMEOUT_MS } from './hub.constants';
import type {
  HubCreatePaymentBody,
  HubPayment,
  HubRetryPaymentBody,
} from './hub.types';

/**
 * Réponse d'erreur du hub (`{ error: { code, message, details } }`). Le
 * message du hub n'est jamais montré au client tel quel (il est en anglais) :
 * le service le traduit d'après `code`.
 */
export class HubApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: unknown,
  ) {
    super(message);
    this.name = 'HubApiError';
  }
}

/**
 * Hub injoignable, délai dépassé ou réponse illisible : l'issue de l'appel
 * est inconnue (le hub a pu créer le paiement).
 */
export class HubUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HubUnavailableError';
  }
}

/**
 * Client du hub de paiement Djomy, appelé par le serveur uniquement (jamais
 * par le navigateur : la clé `X-App-Key` ne quitte pas le backend). La clé
 * n'apparaît dans aucune erreur ni aucun journal.
 */
@Injectable()
export class HubClient {
  constructor(private readonly configService: ConfigService) {}

  createPayment(body: HubCreatePaymentBody): Promise<HubPayment> {
    return this.request('POST', '/v1/payments', body, HUB_WRITE_TIMEOUT_MS);
  }

  getPayment(hubPaymentId: string): Promise<HubPayment> {
    return this.request(
      'GET',
      `/v1/payments/${encodeURIComponent(hubPaymentId)}`,
      undefined,
      HUB_READ_TIMEOUT_MS,
    );
  }

  getPaymentByReference(appReference: string): Promise<HubPayment> {
    return this.request(
      'GET',
      `/v1/payments/by-reference/${encodeURIComponent(appReference)}`,
      undefined,
      HUB_READ_TIMEOUT_MS,
    );
  }

  confirmOtp(hubPaymentId: string, code: string): Promise<HubPayment> {
    return this.request(
      'POST',
      `/v1/payments/${encodeURIComponent(hubPaymentId)}/otp`,
      { code },
      HUB_WRITE_TIMEOUT_MS,
    );
  }

  retryPayment(
    hubPaymentId: string,
    body: HubRetryPaymentBody,
  ): Promise<HubPayment> {
    return this.request(
      'POST',
      `/v1/payments/${encodeURIComponent(hubPaymentId)}/retry`,
      body,
      HUB_WRITE_TIMEOUT_MS,
    );
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    timeoutMs: number,
  ): Promise<HubPayment> {
    const baseUrl = this.configService.get<string>('DJOMY_HUB_BASE_URL');
    const appKey = this.configService.get<string>('DJOMY_HUB_APP_KEY');

    if (!baseUrl || !appKey) {
      throw new HubUnavailableError('Hub Djomy non configuré');
    }

    let response: Response;
    try {
      response = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
        method,
        headers: {
          'X-App-Key': appKey,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
    } catch (error) {
      throw new HubUnavailableError(
        `Hub Djomy injoignable (${method} ${path}) : ${
          error instanceof Error ? error.name : 'erreur inconnue'
        }`,
      );
    }

    const payload = await readJson(response);

    if (response.ok) {
      if (!isRecord(payload) || typeof payload.hub_payment_id !== 'string') {
        throw new HubUnavailableError(
          `Réponse illisible du hub Djomy (${method} ${path}, HTTP ${response.status})`,
        );
      }
      return payload as unknown as HubPayment;
    }

    const error =
      isRecord(payload) && isRecord(payload.error) ? payload.error : {};
    throw new HubApiError(
      response.status,
      typeof error.code === 'string' ? error.code : `HTTP_${response.status}`,
      typeof error.message === 'string' ? error.message : '',
      error.details,
    );
  }
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return JSON.parse(await response.text()) as unknown;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
