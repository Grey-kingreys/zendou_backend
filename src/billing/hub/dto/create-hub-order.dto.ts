import {
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { HubPaymentMethod } from '@prisma/client';
import {
  INVALID_METHOD_MESSAGE,
  PACK_NOT_FOUND_MESSAGE,
} from '../../billing.constants';
import { PAYER_IDENTIFIER_INVALID_MESSAGE } from '../hub.constants';

/** Plus long identifiant accepté par le hub (+224, séparateurs compris). */
export const PAYER_IDENTIFIER_MAX_LENGTH = 40;

/**
 * Corps de `POST /v1/billing/orders`. Ni montant ni crédits : ils viennent du
 * pack côté serveur. La forme fine de `payerIdentifier` est contrôlée par le
 * hub ; il n'est jamais enregistré.
 */
export class CreateHubOrderDto {
  @IsString({ message: PACK_NOT_FOUND_MESSAGE })
  @IsNotEmpty({ message: PACK_NOT_FOUND_MESSAGE })
  packId!: string;

  @IsEnum(HubPaymentMethod, { message: INVALID_METHOD_MESSAGE })
  method!: HubPaymentMethod;

  @IsOptional()
  @IsString({ message: PAYER_IDENTIFIER_INVALID_MESSAGE })
  @MaxLength(PAYER_IDENTIFIER_MAX_LENGTH, {
    message: PAYER_IDENTIFIER_INVALID_MESSAGE,
  })
  payerIdentifier?: string;
}
