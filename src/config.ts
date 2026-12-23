export const SUN_PER_TRX = 1_000_000;

export interface ServerConfig {
  /** API key from TRENGY_API_KEY; null - only open tools. The key is sent only to https://trengy.io. */
  apiKey: string | null;
  /** Purchase settings; null - the buy tool is not offered at all. */
  purchases: PurchaseConfig | null;
  /** Problems found in the settings, for the log (stderr). Never contains the key. */
  warnings: string[];
}

export interface PurchaseConfig {
  /** The most one order may cost, SUN: a positive whole number. */
  maxOrderSun: number;
  /** The most all orders of this launch may cost together, SUN: a positive whole number. */
  maxSessionSun: number;
  /** How long buy_energy waits for delivery before it answers, whole seconds from 0 to 600. */
  waitSeconds: number;
}

/** Parses a TRX amount such as "10" or "2.5" into SUN. Returns null for anything else. */
export function parseTrx(value: string | undefined): number | null {
  if (value === undefined) return null;
  const match = value.trim().match(/^(\d{1,9})(?:\.(\d{1,6}))?$/);
  if (!match) return null;
  const sun = Number(match[1]) * SUN_PER_TRX + Number((match[2] ?? '').padEnd(6, '0'));
  return sun > 0 && Number.isSafeInteger(sun) ? sun : null;
}

/** Parses TRENGY_PURCHASE_WAIT_SECONDS: decimal digits only, 0 to 600. Returns null for anything else. */
export function parseWaitSeconds(value: string): number | null {
  if (!/^\d{1,3}$/.test(value)) return null;
  const seconds = Number(value);
  return seconds <= 600 ? seconds : null;
}

export function formatTrx(sun: number): string {
  const whole = Math.floor(sun / SUN_PER_TRX);
  const fraction = String(sun % SUN_PER_TRX).padStart(6, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : String(whole);
}

const isPositiveSun = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** Checks a config made in code: wrong limits must never reach the purchase tool. Throws TypeError. */
export function checkConfig(config: ServerConfig): void {
  if (config === null || typeof config !== 'object') throw new TypeError('config must be an object');
  if (config.apiKey !== null && (typeof config.apiKey !== 'string' || config.apiKey === '')) {
    throw new TypeError('config.apiKey must be a non-empty string or null');
  }
  const purchases = config.purchases;
  if (purchases === null) return;
  if (purchases === undefined || typeof purchases !== 'object') throw new TypeError('config.purchases must be an object or null');
  if (!isPositiveSun(purchases.maxOrderSun) || !isPositiveSun(purchases.maxSessionSun)) {
    throw new TypeError('config.purchases.maxOrderSun and maxSessionSun must be positive whole numbers of SUN');
  }
  const wait = purchases.waitSeconds;
  if (typeof wait !== 'number' || !Number.isInteger(wait) || wait < 0 || wait > 600) {
    throw new TypeError('config.purchases.waitSeconds must be a whole number from 0 to 600');
  }
  if (config.apiKey === null) throw new TypeError('config.purchases needs config.apiKey');
}

/** Reads the settings from environment variables. */
export function configFromEnv(env: Record<string, string | undefined>): ServerConfig {
  const warnings: string[] = [];
  const apiKey = env.TRENGY_API_KEY?.trim() ? env.TRENGY_API_KEY.trim() : null;
  if (env.TRENGY_BASE_URL !== undefined) {
    warnings.push('TRENGY_BASE_URL is not supported and is ignored: this server sends the API key only to https://trengy.io.');
  }
  let purchases: PurchaseConfig | null = null;
  const allow = env.TRENGY_ALLOW_PURCHASES;
  if (allow !== undefined && allow !== '' && allow !== 'true' && allow !== 'false') {
    warnings.push('TRENGY_ALLOW_PURCHASES must be "true" or "false": purchases stay off.');
  }
  if (allow === 'true') {
    const maxOrderSun = parseTrx(env.TRENGY_MAX_TRX_PER_ORDER);
    const maxSessionSun = parseTrx(env.TRENGY_MAX_TRX_PER_SESSION);
    const wait = env.TRENGY_PURCHASE_WAIT_SECONDS === undefined ? 30 : parseWaitSeconds(env.TRENGY_PURCHASE_WAIT_SECONDS);
    if (apiKey === null) {
      warnings.push('TRENGY_ALLOW_PURCHASES=true needs TRENGY_API_KEY: purchases stay off.');
    } else if (maxOrderSun === null || maxSessionSun === null) {
      warnings.push(
        'TRENGY_ALLOW_PURCHASES=true needs TRENGY_MAX_TRX_PER_ORDER and TRENGY_MAX_TRX_PER_SESSION ' +
          '(positive TRX amounts such as 10 or 2.5): purchases stay off.',
      );
    } else if (wait === null) {
      warnings.push('TRENGY_PURCHASE_WAIT_SECONDS must be a whole number from 0 to 600, digits only: purchases stay off.');
    } else {
      purchases = { maxOrderSun, maxSessionSun, waitSeconds: wait };
    }
  }
  return { apiKey, purchases, warnings };
}
