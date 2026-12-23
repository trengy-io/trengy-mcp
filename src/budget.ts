import { formatTrx } from './config.js';

/**
 * What is known about one purchase (one clientOrderId) in this launch:
 * - `reserved`: its cost is counted; no attempt so far may have reached Trengy, or every answer was a refusal;
 * - `unknown`: an attempt may have reached Trengy and no answer proved the outcome: it may have been charged;
 * - `accepted`: Trengy confirmed the order;
 * - `refused`: Trengy refused it and nothing was charged; its cost is given back, but the clientOrderId stays
 *   bound to these parameters (one clientOrderId is one purchase).
 */
export type PurchaseState = 'reserved' | 'unknown' | 'accepted' | 'refused';

export interface Purchase {
  readonly clientOrderId: string;
  readonly fingerprint: string;
  /** SUN counted against the session limit: the reservation, or the real charge when it is higher; 0 when refused. */
  costSun: number;
  /** The cost of the order as asked: what a repeat of a refused purchase reserves again. */
  readonly askedSun: number;
  state: PurchaseState;
  orderId: number | null;
  chargedSun: number | null;
  balance: unknown;
  /** The status in the purchase confirmation. */
  status: string | null;
}

export type Reservation = { ok: true; purchase: Purchase; repeat: boolean } | { ok: false; reason: string };

const isPositiveSun = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/**
 * Spending limits of one launch. A purchase reserves its cost before the request is sent,
 * so parallel calls cannot pass the limit together.
 */
export class PurchaseBudget {
  readonly maxOrderSun: number;
  readonly maxSessionSun: number;
  #spentSun = 0;
  readonly #purchases = new Map<string, Purchase>();

  constructor(maxOrderSun: number, maxSessionSun: number) {
    if (!isPositiveSun(maxOrderSun) || !isPositiveSun(maxSessionSun)) {
      throw new TypeError('maxOrderSun and maxSessionSun must be positive whole numbers of SUN');
    }
    this.maxOrderSun = maxOrderSun;
    this.maxSessionSun = maxSessionSun;
  }

  get spentSun(): number {
    return this.#spentSun;
  }

  get remainingSun(): number {
    return Math.max(0, this.maxSessionSun - this.#spentSun);
  }

  /**
   * A known purchase with the same parameters is a repeat: nothing new is counted, except for a refused one,
   * which reserves its cost again. Other parameters with a known clientOrderId are refused.
   */
  reserve(clientOrderId: string, fingerprint: string, costSun: number): Reservation {
    const known = this.#purchases.get(clientOrderId);
    if (known && known.fingerprint !== fingerprint) return { ok: false, reason: this.#otherParameters(known) };
    if (known && known.state !== 'refused') return { ok: true, purchase: known, repeat: true };
    const limit = this.#check(known ? known.askedSun : costSun);
    if (limit !== null) return { ok: false, reason: limit };
    if (known) {
      known.state = 'reserved';
      known.costSun = known.askedSun;
      this.#spentSun += known.askedSun;
      return { ok: true, purchase: known, repeat: true };
    }
    const purchase: Purchase = {
      clientOrderId,
      fingerprint,
      costSun,
      askedSun: costSun,
      state: 'reserved',
      orderId: null,
      chargedSun: null,
      balance: undefined,
      status: null,
    };
    this.#spentSun += costSun;
    this.#purchases.set(clientOrderId, purchase);
    return { ok: true, purchase, repeat: false };
  }

  #check(costSun: number): string | null {
    if (!isPositiveSun(costSun)) return 'The cost of this order cannot be calculated. Nothing was bought.';
    if (costSun > this.maxOrderSun) {
      return `This order costs ${formatTrx(costSun)} TRX: more than the limit of ${formatTrx(this.maxOrderSun)} TRX per order (TRENGY_MAX_TRX_PER_ORDER). Nothing was bought.`;
    }
    if (this.#spentSun + costSun > this.maxSessionSun) {
      return `This order costs ${formatTrx(costSun)} TRX, but only ${formatTrx(this.remainingSun)} TRX of the ${formatTrx(this.maxSessionSun)} TRX limit of this session (TRENGY_MAX_TRX_PER_SESSION) is left. Nothing was bought.`;
    }
    return null;
  }

  #otherParameters(known: Purchase): string {
    const id = `clientOrderId "${known.clientOrderId}"`;
    const original = `[receiveAddress, resourceValue, expectedPrice] = ${known.fingerprint}`;
    if (known.state === 'accepted') {
      return `${id} was already used in this session for order ${known.orderId} with other parameters (${original}). Nothing was sent. Use a new clientOrderId for a new purchase.`;
    }
    if (known.state === 'refused') {
      return `${id} was used in this session for a refused purchase with other parameters (${original}). One clientOrderId is one purchase: use a new clientOrderId for a new purchase. Nothing was sent.`;
    }
    return (
      `${id} was used in this session for a purchase with other parameters (${original}) whose outcome is still unknown: ` +
      'it may have been charged. Nothing was sent. Do not buy again with a new clientOrderId: first settle that purchase by ' +
      'repeating the call with its original parameters and the same clientOrderId (it never charges twice), or find it with list_orders.'
    );
  }

  /** Trengy refused this call: gives the cost back, but only when no attempt for this clientOrderId may have been charged. */
  release(purchase: Purchase): boolean {
    if (purchase.state !== 'reserved' || this.#purchases.get(purchase.clientOrderId) !== purchase) return false;
    this.#refuse(purchase);
    return true;
  }

  /**
   * Trengy answered idempotency_conflict to these exact parameters: the clientOrderId belongs to another body,
   * so no order with these parameters exists under it and the cost is given back even after an unknown outcome.
   */
  releaseConflict(purchase: Purchase): boolean {
    if ((purchase.state !== 'reserved' && purchase.state !== 'unknown') || this.#purchases.get(purchase.clientOrderId) !== purchase) {
      return false;
    }
    this.#refuse(purchase);
    return true;
  }

  #refuse(purchase: Purchase): void {
    this.#spentSun -= purchase.costSun;
    purchase.costSun = 0;
    purchase.state = 'refused';
  }

  /** An attempt may have reached Trengy: the cost stays counted until the outcome is known. */
  markUnknown(purchase: Purchase): void {
    if (purchase.state === 'reserved') purchase.state = 'unknown';
  }

  /** Trengy confirmed the order: the real charge is counted when it is higher than the reservation. */
  accept(purchase: Purchase, orderId: number, chargedSun: number, balance: unknown, status: string): void {
    purchase.state = 'accepted';
    purchase.orderId = orderId;
    purchase.chargedSun = chargedSun;
    purchase.balance = balance;
    purchase.status = status;
    if (chargedSun > purchase.costSun) {
      this.#spentSun += chargedSun - purchase.costSun;
      purchase.costSun = chargedSun;
    }
  }
}
