import { IsBoolean } from 'class-validator';

/** Permissions cochées par l'utilisateur sur la page de consentement. */
export class ApproveOAuthRequestDto {
  @IsBoolean({ message: 'La permission de lecture doit être un booléen' })
  canRead!: boolean;

  @IsBoolean({ message: "La permission d'envoi doit être un booléen" })
  canSend!: boolean;

  @IsBoolean({
    message: 'La permission de gestion des domaines doit être un booléen',
  })
  canManageDomains!: boolean;
}
