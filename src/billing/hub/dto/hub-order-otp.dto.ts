import { IsString, Matches } from 'class-validator';
import { OTP_CODE_FORMAT_MESSAGE } from '../hub.constants';

/** Corps de `POST /v1/billing/orders/:id/otp` : 4 à 6 chiffres. */
export class HubOrderOtpDto {
  @IsString({ message: OTP_CODE_FORMAT_MESSAGE })
  @Matches(/^\d{4,6}$/, { message: OTP_CODE_FORMAT_MESSAGE })
  code!: string;
}
