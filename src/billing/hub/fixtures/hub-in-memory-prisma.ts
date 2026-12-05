import {
  HubOrderStatus,
  HubPaymentMethod,
  type HubOrder,
} from '@prisma/client';

/**
 * Double en mémoire de Prisma pour les tests du paiement par le hub (V24).
 * Sémantique réelle sur le sous-ensemble utilisé : unicité de `eventId`
 * (`createMany` + `skipDuplicates`), filtres `id`/`userId`/`status`
 * (valeur ou `in`)/`OR` sur `lastHubReadAt`, transactions avec retour arrière.
 * Le verrou `FOR UPDATE` n'a pas d'équivalent ici : il est prouvé en base
 * réelle.
 */

export interface StoredCreditEntry {
  userId: string;
  delta: number;
  reason: string;
  reference: string | null;
}

export interface StoredEvent {
  eventId: string;
  type: string;
  hubPaymentId: string | null;
  orderId: string | null;
  occurredAt: Date | null;
  payload: unknown;
}

type Where = Record<string, unknown>;

function matches(row: Record<string, unknown>, where: Where): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === 'OR') {
      return (condition as Where[]).some((branch) => matches(row, branch));
    }
    const value = row[key];
    if (condition === null) {
      return value === null || value === undefined;
    }
    if (
      typeof condition === 'object' &&
      !(condition instanceof Date) &&
      !Array.isArray(condition)
    ) {
      const ops = condition as { in?: unknown[]; lt?: Date };
      if (ops.in && !ops.in.includes(value)) {
        return false;
      }
      if (
        ops.lt &&
        !(value instanceof Date && value.getTime() < ops.lt.getTime())
      ) {
        return false;
      }
      return true;
    }
    return value === condition;
  });
}

export class HubInMemoryPrisma {
  orders = new Map<string, HubOrder>();
  events = new Map<string, StoredEvent>();
  credits: StoredCreditEntry[] = [];
  private sequence = 0;

  /** Ajoute une commande prête à l'emploi (tests). */
  seedOrder(overrides: Partial<HubOrder> = {}): HubOrder {
    this.sequence += 1;
    const now = new Date('2026-11-27T10:00:00.000Z');
    const order: HubOrder = {
      id: `ord${this.sequence}`,
      userId: 'user_1',
      packId: 'starter',
      credits: 15_000,
      amountGnf: 50_000,
      method: HubPaymentMethod.OM,
      hubPaymentId: null,
      status: HubOrderStatus.PENDING,
      hubStatus: null,
      redirectUrl: null,
      otpRequired: false,
      attempt: 1,
      failureReason: null,
      retryAfter: null,
      refundShortfall: null,
      lastHubReadAt: null,
      createdAt: now,
      paidAt: null,
      updatedAt: now,
      ...overrides,
    };
    this.orders.set(order.id, order);
    return order;
  }

  balance(userId: string): number {
    return this.credits
      .filter((entry) => entry.userId === userId)
      .reduce((sum, entry) => sum + entry.delta, 0);
  }

  hubOrder = {
    create: ({ data }: { data: Partial<HubOrder> }): Promise<HubOrder> =>
      Promise.resolve(this.seedOrder(data)),
    findFirst: ({ where }: { where: Where }): Promise<HubOrder | null> =>
      Promise.resolve(
        [...this.orders.values()].find((order) =>
          matches(order as unknown as Record<string, unknown>, where),
        ) ?? null,
      ),
    findUniqueOrThrow: ({
      where,
    }: {
      where: { id: string };
    }): Promise<HubOrder> => {
      const order = this.orders.get(where.id);
      return order
        ? Promise.resolve({ ...order })
        : Promise.reject(new Error(`HubOrder ${where.id} introuvable`));
    },
    findMany: ({
      where,
      skip = 0,
      take,
    }: {
      where: Where;
      skip?: number;
      take?: number;
    }): Promise<HubOrder[]> => {
      const rows = [...this.orders.values()]
        .filter((order) =>
          matches(order as unknown as Record<string, unknown>, where),
        )
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      return Promise.resolve(
        rows.slice(skip, take === undefined ? undefined : skip + take),
      );
    },
    count: ({ where }: { where: Where }): Promise<number> =>
      Promise.resolve(
        [...this.orders.values()].filter((order) =>
          matches(order as unknown as Record<string, unknown>, where),
        ).length,
      ),
    update: ({
      where,
      data,
    }: {
      where: { id: string };
      data: Partial<HubOrder>;
    }): Promise<HubOrder> => {
      const order = this.orders.get(where.id);
      if (!order) {
        return Promise.reject(new Error(`HubOrder ${where.id} introuvable`));
      }
      const updated = { ...order, ...data, updatedAt: new Date() };
      this.orders.set(order.id, updated);
      return Promise.resolve({ ...updated });
    },
    updateMany: ({
      where,
      data,
    }: {
      where: Where;
      data: Partial<HubOrder>;
    }): Promise<{ count: number }> => {
      let count = 0;
      for (const order of this.orders.values()) {
        if (matches(order, where)) {
          this.orders.set(order.id, {
            ...order,
            ...data,
            updatedAt: new Date(),
          });
          count += 1;
        }
      }
      return Promise.resolve({ count });
    },
  };

  hubNotificationEvent = {
    createMany: ({
      data,
      skipDuplicates,
    }: {
      data: StoredEvent[];
      skipDuplicates?: boolean;
    }): Promise<{ count: number }> => {
      let count = 0;
      for (const event of data) {
        if (this.events.has(event.eventId)) {
          if (!skipDuplicates) {
            return Promise.reject(new Error('Unique constraint (eventId)'));
          }
          continue;
        }
        this.events.set(event.eventId, { ...event });
        count += 1;
      }
      return Promise.resolve({ count });
    },
  };

  creditEntry = {
    create: ({ data }: { data: StoredCreditEntry }): Promise<unknown> => {
      this.credits.push({ ...data, reference: data.reference ?? null });
      return Promise.resolve(data);
    },
    aggregate: ({
      where,
    }: {
      where: { userId: string };
    }): Promise<{ _sum: { delta: number | null } }> => {
      this.lockLog.push(`balance:${where.userId}`);
      const entries = this.credits.filter(
        (entry) => entry.userId === where.userId,
      );
      return Promise.resolve({
        _sum: {
          delta: entries.length > 0 ? this.balance(where.userId) : null,
        },
      });
    },
  };

  /**
   * Journal des verrous et lectures de solde, dans l'ordre : `order:<id>`,
   * `user:<id>` (verrou du compte, V25), `balance:<id>` (lecture du solde).
   */
  readonly lockLog: string[] = [];

  /** `SELECT "id" FROM "HubOrder"|"User" WHERE "id" = $1 FOR UPDATE`. */
  $queryRaw = (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<{ id: string }[]> => {
    const id = values[0];
    if (strings.join('?').includes('"User"')) {
      this.lockLog.push(`user:${String(id)}`);
      return Promise.resolve([{ id: String(id) }]);
    }
    this.lockLog.push(`order:${String(id)}`);
    return Promise.resolve(
      typeof id === 'string' && this.orders.has(id) ? [{ id }] : [],
    );
  };

  $transaction = async <T>(fn: (tx: this) => Promise<T>): Promise<T> => {
    const snapshot = {
      orders: new Map(this.orders),
      events: new Map(this.events),
      credits: [...this.credits],
    };
    try {
      return await fn(this);
    } catch (error) {
      this.orders = snapshot.orders;
      this.events = snapshot.events;
      this.credits = snapshot.credits;
      throw error;
    }
  };
}
