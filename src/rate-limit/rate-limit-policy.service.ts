import { Injectable, type ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DAY_WINDOW_MS,
  HOUR_WINDOW_MS,
  MINUTE_WINDOW_MS,
  RATE_LIMIT_DEFAULTS,
  RATE_LIMIT_POLICY,
  RATE_LIMIT_WINDOW,
  TRACKER_KIND,
} from './rate-limit.constants';
import { readRateLimitPolicyId } from './rate-limit.decorator';
import type {
  RateLimitPolicyId,
  RateLimitWindow,
  RateLimitWindowName,
  ResolvedRateLimitPolicy,
} from './rate-limit.types';

/** Lecture d'une limite : variable d'environnement, sinon défaut documenté. */
export type LimitReader = (envName: string, fallback: number) => number;

const perMinute = (limit: number): RateLimitWindow => ({
  limit,
  ttl: MINUTE_WINDOW_MS,
});

const perHour = (limit: number): RateLimitWindow => ({
  limit,
  ttl: HOUR_WINDOW_MS,
});

const perDay = (limit: number): RateLimitWindow => ({
  limit,
  ttl: DAY_WINDOW_MS,
});

/**
 * Construit la table complète des politiques à partir de l'environnement.
 *
 * Fonction pure (aucune dépendance Nest) pour rester testable telle quelle.
 */
export function buildRateLimitPolicies(
  read: LimitReader,
): Record<RateLimitPolicyId, ResolvedRateLimitPolicy> {
  const loginPerMinute = read(
    'RATE_LIMIT_LOGIN_PER_MINUTE',
    RATE_LIMIT_DEFAULTS.LOGIN_PER_MINUTE,
  );
  const loginPerHour = read(
    'RATE_LIMIT_LOGIN_PER_HOUR',
    RATE_LIMIT_DEFAULTS.LOGIN_PER_HOUR,
  );
  const registerPerHour = read(
    'RATE_LIMIT_REGISTER_PER_HOUR',
    RATE_LIMIT_DEFAULTS.REGISTER_PER_HOUR,
  );
  const registerPerDay = read(
    'RATE_LIMIT_REGISTER_PER_DAY',
    RATE_LIMIT_DEFAULTS.REGISTER_PER_DAY,
  );

  return {
    [RATE_LIMIT_POLICY.DEFAULT]: {
      id: RATE_LIMIT_POLICY.DEFAULT,
      tracker: TRACKER_KIND.IDENTITY,
      exempt: false,
      windows: {
        [RATE_LIMIT_WINDOW.MINUTE]: perMinute(
          read(
            'RATE_LIMIT_DEFAULT_PER_MINUTE',
            RATE_LIMIT_DEFAULTS.DEFAULT_PER_MINUTE,
          ),
        ),
      },
    },

    // Connexion : deux fenêtres cumulées (rafale courte + acharnement lent),
    // chacune comptée en parallèle sur l'IP et sur l'email visé.
    [RATE_LIMIT_POLICY.LOGIN]: {
      id: RATE_LIMIT_POLICY.LOGIN,
      tracker: TRACKER_KIND.IP_AND_EMAIL,
      exempt: false,
      windows: {
        [RATE_LIMIT_WINDOW.MINUTE]: perMinute(loginPerMinute),
        [RATE_LIMIT_WINDOW.HOUR]: perHour(loginPerHour),
        [RATE_LIMIT_WINDOW.MINUTE_ALT]: perMinute(loginPerMinute),
        [RATE_LIMIT_WINDOW.HOUR_ALT]: perHour(loginPerHour),
      },
    },

    // Inscription : le compteur qui compte vraiment est celui par IP (un
    // attaquant change d'email à chaque tentative). Le compteur par email est
    // conservé pour le cas de la même adresse rejouée en boucle.
    //
    // La fenêtre journalière (E2) ferme la porte laissée ouverte par la seule
    // fenêtre horaire : 3 comptes par heure, c'est 72 par jour pour qui sait
    // attendre. Voir `REGISTER_PER_DAY`.
    [RATE_LIMIT_POLICY.REGISTER]: {
      id: RATE_LIMIT_POLICY.REGISTER,
      tracker: TRACKER_KIND.IP_AND_EMAIL,
      exempt: false,
      windows: {
        [RATE_LIMIT_WINDOW.HOUR]: perHour(registerPerHour),
        [RATE_LIMIT_WINDOW.HOUR_ALT]: perHour(registerPerHour),
        [RATE_LIMIT_WINDOW.DAY]: perDay(registerPerDay),
        [RATE_LIMIT_WINDOW.DAY_ALT]: perDay(registerPerDay),
      },
    },

    [RATE_LIMIT_POLICY.CHANGE_PASSWORD]: {
      id: RATE_LIMIT_POLICY.CHANGE_PASSWORD,
      tracker: TRACKER_KIND.USER,
      exempt: false,
      windows: {
        [RATE_LIMIT_WINDOW.HOUR]: perHour(
          read(
            'RATE_LIMIT_CHANGE_PASSWORD_PER_HOUR',
            RATE_LIMIT_DEFAULTS.CHANGE_PASSWORD_PER_HOUR,
          ),
        ),
      },
    },

    // Renvoi du lien de confirmation : compté par utilisateur, jamais par IP.
    // La cible à protéger n'est pas l'infrastructure mais la boîte aux lettres
    // du titulaire de l'adresse — voir `RESEND_CONFIRMATION_PER_HOUR`.
    [RATE_LIMIT_POLICY.RESEND_CONFIRMATION]: {
      id: RATE_LIMIT_POLICY.RESEND_CONFIRMATION,
      tracker: TRACKER_KIND.USER,
      exempt: false,
      windows: {
        [RATE_LIMIT_WINDOW.HOUR]: perHour(
          read(
            'RATE_LIMIT_RESEND_CONFIRMATION_PER_HOUR',
            RATE_LIMIT_DEFAULTS.RESEND_CONFIRMATION_PER_HOUR,
          ),
        ),
      },
    },

    [RATE_LIMIT_POLICY.EMAIL_SEND]: {
      id: RATE_LIMIT_POLICY.EMAIL_SEND,
      tracker: TRACKER_KIND.API_KEY,
      exempt: false,
      windows: {
        [RATE_LIMIT_WINDOW.MINUTE]: perMinute(
          read(
            'RATE_LIMIT_EMAILS_PER_MINUTE',
            RATE_LIMIT_DEFAULTS.EMAILS_PER_MINUTE,
          ),
        ),
      },
    },

    // Ajout de domaine (V25) : par utilisateur, que l'appel vienne d'une
    // session ou d'une clé (le tracker résout le propriétaire de la clé).
    [RATE_LIMIT_POLICY.DOMAIN_CREATE]: {
      id: RATE_LIMIT_POLICY.DOMAIN_CREATE,
      tracker: TRACKER_KIND.USER,
      exempt: false,
      windows: {
        [RATE_LIMIT_WINDOW.HOUR]: perHour(
          read(
            'RATE_LIMIT_DOMAIN_CREATE_PER_HOUR',
            RATE_LIMIT_DEFAULTS.DOMAIN_CREATE_PER_HOUR,
          ),
        ),
      },
    },

    // Enregistrement dynamique OAuth (V27) : route publique, comptée par IP.
    [RATE_LIMIT_POLICY.OAUTH_REGISTER]: {
      id: RATE_LIMIT_POLICY.OAUTH_REGISTER,
      tracker: TRACKER_KIND.IP,
      exempt: false,
      windows: {
        [RATE_LIMIT_WINDOW.HOUR]: perHour(
          read(
            'RATE_LIMIT_OAUTH_REGISTER_PER_HOUR',
            RATE_LIMIT_DEFAULTS.OAUTH_REGISTER_PER_HOUR,
          ),
        ),
      },
    },

    [RATE_LIMIT_POLICY.DOMAIN_CHECK]: {
      id: RATE_LIMIT_POLICY.DOMAIN_CHECK,
      tracker: TRACKER_KIND.USER,
      exempt: false,
      windows: {
        [RATE_LIMIT_WINDOW.HOUR]: perHour(
          read(
            'RATE_LIMIT_DOMAIN_CHECK_PER_HOUR',
            RATE_LIMIT_DEFAULTS.DOMAIN_CHECK_PER_HOUR,
          ),
        ),
      },
    },

    // Comme DOMAIN_CHECK : compté par utilisateur, jamais par IP (NAT
    // opérateur guinéen). Fenêtre horaire plus large, car cet appel ne coûte
    // rien côté AWS — seulement des résolutions DNS locales.
    [RATE_LIMIT_POLICY.DNS_CHECK]: {
      id: RATE_LIMIT_POLICY.DNS_CHECK,
      tracker: TRACKER_KIND.USER,
      exempt: false,
      windows: {
        [RATE_LIMIT_WINDOW.HOUR]: perHour(
          read(
            'RATE_LIMIT_DNS_CHECK_PER_HOUR',
            RATE_LIMIT_DEFAULTS.DNS_CHECK_PER_HOUR,
          ),
        ),
      },
    },

    [RATE_LIMIT_POLICY.SNS_WEBHOOK]: {
      id: RATE_LIMIT_POLICY.SNS_WEBHOOK,
      tracker: TRACKER_KIND.IP,
      exempt: false,
      windows: {
        [RATE_LIMIT_WINDOW.MINUTE]: perMinute(
          read('RATE_LIMIT_SNS_PER_MINUTE', RATE_LIMIT_DEFAULTS.SNS_PER_MINUTE),
        ),
      },
    },

    // Rapports de violation CSP : route publique, non authentifiée, dont
    // l'émetteur est le navigateur d'un visiteur. Comptée par IP faute de
    // mieux - il n'y a pas d'identité à compter - et volontairement basse :
    // le journal est la seule chose que cette route consomme, c'est donc lui
    // qu'il faut protéger.
    [RATE_LIMIT_POLICY.CSP_REPORT]: {
      id: RATE_LIMIT_POLICY.CSP_REPORT,
      tracker: TRACKER_KIND.IP,
      exempt: false,
      windows: {
        [RATE_LIMIT_WINDOW.MINUTE]: perMinute(
          read(
            'RATE_LIMIT_CSP_REPORT_PER_MINUTE',
            RATE_LIMIT_DEFAULTS.CSP_REPORT_PER_MINUTE,
          ),
        ),
      },
    },

    [RATE_LIMIT_POLICY.GOOGLE_AUTH]: {
      id: RATE_LIMIT_POLICY.GOOGLE_AUTH,
      tracker: TRACKER_KIND.IP,
      exempt: false,
      windows: {
        [RATE_LIMIT_WINDOW.MINUTE]: perMinute(
          read(
            'RATE_LIMIT_GOOGLE_AUTH_PER_MINUTE',
            RATE_LIMIT_DEFAULTS.GOOGLE_AUTH_PER_MINUTE,
          ),
        ),
      },
    },

    [RATE_LIMIT_POLICY.EXEMPT]: {
      id: RATE_LIMIT_POLICY.EXEMPT,
      tracker: TRACKER_KIND.IP,
      exempt: true,
      windows: {},
    },
  };
}

/**
 * Expose la politique applicable à une requête donnée, limites déjà résolues
 * depuis l'environnement au démarrage (aucune lecture de config par requête).
 */
@Injectable()
export class RateLimitPolicyService {
  private readonly policies: Record<RateLimitPolicyId, ResolvedRateLimitPolicy>;

  constructor(configService: ConfigService) {
    this.policies = buildRateLimitPolicies(
      (envName, fallback) => configService.get<number>(envName) ?? fallback,
    );
  }

  /** Politique de la route courante (jamais `undefined`). */
  policyFor(context: ExecutionContext): ResolvedRateLimitPolicy {
    return (
      this.policies[readRateLimitPolicyId(context)] ??
      this.policies[RATE_LIMIT_POLICY.DEFAULT]
    );
  }

  /** Fenêtre applicable, ou `undefined` si ce compteur ne concerne pas la route. */
  windowFor(
    context: ExecutionContext,
    windowName: RateLimitWindowName,
  ): RateLimitWindow | undefined {
    return this.policyFor(context).windows[windowName];
  }

  /** `true` uniquement pour les routes explicitement exemptées (`/health`). */
  isExempt(context: ExecutionContext): boolean {
    return this.policyFor(context).exempt;
  }
}
