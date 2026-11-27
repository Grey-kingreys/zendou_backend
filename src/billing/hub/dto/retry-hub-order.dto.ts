import { IsOptional, IsString, MaxLength } from 'class-validator';
import { PAYER_IDENTIFIER_INVALID_MESSAGE } from '../hub.constants';
import { PAYER_IDENTIFIER_MAX_LENGTH } from './create-hub-order.dto';

/**
 * Corps de `POST /v1/billing/orders/:id/retry`. Le hub ne garde pas le numéro
 * du payeur : il est redemandé à chaque tentative (sauf carte).
 */
export class RetryHubOrderDto {
  @IsOptional()
  @IsString({ message: PAYER_IDENTIFIER_INVALID_MESSAGE })
  @MaxLength(PAYER_IDENTIFIER_MAX_LENGTH, {
    message: PAYER_IDENTIFIER_INVALID_MESSAGE,
  })
  payerIdentifier?: string;
}
