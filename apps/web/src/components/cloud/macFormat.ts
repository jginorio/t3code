/** A price in the catalog's currency, from whole cents. */
export function formatMacPrice(cents: number, currency: string, locale?: string) {
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: currency.toUpperCase(),
    }).format(cents / 100);
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency.toUpperCase()}`;
  }
}

/** A reservation period such as "24 hours" or "7 days". */
export function formatMacPeriod(seconds: number, locale?: string) {
  const hours = seconds / 3600;
  const [unit, value] = hours >= 48 && hours % 24 === 0 ? ["day", hours / 24] : ["hour", hours];
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit,
    unitDisplay: "long",
    maximumFractionDigits: 1,
  }).format(value as number);
}

/** The Mac's memory as GB, which is how Apple names models. */
export function formatMacMemory(memoryMib: number) {
  return Math.round(memoryMib / 1024);
}

/** When a reservation ends, in the viewer's own time. */
export function formatMacEnd(periodEnd: string, locale?: string) {
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(
    new Date(periodEnd),
  );
}
