import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { STATUS_CODES } from 'http';
import {
  API_KEY_SEND_FORBIDDEN_CODE,
  API_KEY_SEND_FORBIDDEN_MESSAGE,
} from './api-keys.constants';
import type { ApiKeyAuthenticatedRequest } from './api-keys.types';

/**
 * Refuse en 403 une clé API sans la permission d'envoi (`ApiKey.canSend`,
 * V26) sur `POST /v1/emails`.
 *
 * Doit s'exécuter APRES `ApiKeyAuthGuard` (qui pose `apiKeyCanSend`). C'est un
 * garde, donc il passe avant les pipes et le contrôleur, et bien avant le
 * service d'envoi : aucun email, aucun débit, aucun comptage de quota n'est
 * possible pour une clé refusée. Échec fermé : tout autre état que `true`
 * (drapeau absent) refuse. Le relais SMTP n'utilise pas de clé API et ne passe
 * donc jamais ici.
 */
@Injectable()
export class ApiKeySendGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context
      .switchToHttp()
      .getRequest<ApiKeyAuthenticatedRequest>();

    if (request.apiKeyCanSend !== true) {
      throw new ForbiddenException({
        statusCode: HttpStatus.FORBIDDEN,
        error: STATUS_CODES[HttpStatus.FORBIDDEN],
        message: API_KEY_SEND_FORBIDDEN_MESSAGE,
        code: API_KEY_SEND_FORBIDDEN_CODE,
      });
    }

    return true;
  }
}
