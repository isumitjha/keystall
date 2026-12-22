// Amounts are integers in the currency's smallest unit, as Stripe takes them
// (docs.stripe.com/currencies#minor-units).

/** Stripe's zero-decimal currencies: 500 JPY is sent as 500, not 50000. */
const ZERO_DECIMAL = new Set(
    "bif clp djf gnf jpy kmf krw mga pyg rwf ugx vnd vuv xaf xof xpf".split(" "),
);
/** Three-decimal currencies need amounts rounded to tens; not supported yet. */
const THREE_DECIMAL = new Set(["bhd", "jod", "kwd", "omr", "tnd"]);

/** Stripe refuses amounts with more than eight digits. */
export const MAX_AMOUNT = 99_999_999;

export function validCurrency(currency: string): boolean {
    return /^[a-z]{3}$/.test(currency) && !THREE_DECIMAL.has(currency);
}

export const decimals = (currency: string) => (ZERO_DECIMAL.has(currency) ? 0 : 2);

/** "12.5" or "12.50" in USD is 1250; null if it isn't a plain amount. */
export function parseMoney(text: string, currency: string): number | null {
    const d = decimals(currency);
    const m = /^(\d{1,9})(?:[.,](\d+))?$/.exec(text.trim());
    if (!m) return null;
    const frac = m[2] ?? "";
    if (frac.length > d) return null;
    const amount = Number(m[1]) * 10 ** d + Number(frac.padEnd(d, "0") || 0);
    return Number.isSafeInteger(amount) && amount <= MAX_AMOUNT ? amount : null;
}

export function formatMoney(amount: number, currency: string): string {
    const d = decimals(currency);
    try {
        return new Intl.NumberFormat("en", {
            style: "currency",
            currency: currency.toUpperCase(),
            minimumFractionDigits: d,
            maximumFractionDigits: d,
        }).format(amount / 10 ** d);
    } catch {
        return `${(amount / 10 ** d).toFixed(d)} ${currency.toUpperCase()}`;
    }
}

/**
 * The amount in the currency's main unit, for spreadsheets: 1250 USD is "12.50", 5 USD "0.05",
 * 500 JPY "500". Worked out on the digits, so it is exact for any amount.
 */
export function decimalMoney(amount: number, currency: string): string {
    if (!Number.isSafeInteger(amount) || amount < 0)
        throw new Error(`not an amount in the smallest unit: ${amount}`);
    const d = decimals(currency);
    if (d === 0) return String(amount);
    const digits = String(amount).padStart(d + 1, "0");
    return `${digits.slice(0, -d)}.${digits.slice(-d)}`;
}

/** The amount as typed in a form: 1250 USD is "12.50". */
export function plainMoney(amount: number, currency: string): string {
    const d = decimals(currency);
    return (amount / 10 ** d).toFixed(d);
}
