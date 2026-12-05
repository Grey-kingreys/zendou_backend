import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

export class CreateApiKeyDto {
  @IsString()
  @MinLength(1, { message: 'Le nom est requis' })
  @MaxLength(100, {
    message: 'Le nom doit contenir au plus 100 caractères',
  })
  name!: string;

  /**
   * Portée par domaine (B27). Absent ou vide : tous les domaines du compte.
   * Sinon : identifiants de domaines vérifiés du compte (contrôlés par le
   * service).
   */
  @IsOptional()
  @IsArray({ message: 'Les domaines doivent être une liste' })
  @ArrayMaxSize(50, {
    message: 'Une portée ne peut pas contenir plus de 50 domaines',
  })
  @IsString({ each: true, message: 'Chaque domaine doit être un identifiant' })
  domainIds?: string[];

  /**
   * Autorise la lecture du journal des envois et des domaines (serveur MCP).
   * Absent : `false`. Immuable après création, comme la portée.
   */
  @IsOptional()
  @IsBoolean({ message: 'La permission de lecture doit être un booléen' })
  canRead?: boolean;

  /**
   * Autorise l'ajout et la vérification de domaines par clé (V25). Absent :
   * `false`. Réservé aux clés de portée ALL (400 avec `domainIds` non vide).
   * Immuable après création.
   */
  @IsOptional()
  @IsBoolean({
    message: 'La permission de gestion des domaines doit être un booléen',
  })
  canManageDomains?: boolean;
}
