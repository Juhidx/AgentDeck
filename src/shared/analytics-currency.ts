import type { AnalyticsPreferences } from './analytics';

// ECB euro reference rates, 2026-12-01. Converted figures are display estimates.
// https://www.ecb.europa.eu/stats/exchange/eurofxref/shared/pdf/2026/12/20261201.pdf
const euroRates: Record<AnalyticsPreferences['displayCurrency'], number> = {
  USD: 1.0907, EUR: 1, GBP: 0.83543, JPY: 174.37, CAD: 1.5550, AUD: 1.6403, CHF: 0.9193, CNY: 7.2691, INR: 100.8933,
};

export function formatAnalyticsCost(usd: number, currency: AnalyticsPreferences['displayCurrency'],
  decimals: AnalyticsPreferences['costDecimals'], locale?: string): string {
  const converted = usd * (euroRates[currency] / euroRates.USD);
  const amount = Number.isFinite(converted) && converted !== 0 ? converted : 0;
  const formatted = new Intl.NumberFormat(locale, {
    style: 'currency', currency, minimumFractionDigits: decimals, maximumFractionDigits: decimals,
  }).format(amount);
  return currency === 'USD' ? formatted : `≈${formatted}`;
}
