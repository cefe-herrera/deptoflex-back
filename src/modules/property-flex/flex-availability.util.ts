export interface FlexBookedPeriodLike {
  startDate: string;
  endDate: string;
}

function parseDateOnly(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}

export function toDateOnly(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function addMonthsISO(iso: string, months: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const date = new Date(y, m - 1 + months, d);
  return toDateOnly(date);
}

function rangesOverlap(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  const aS = parseDateOnly(aStart).getTime();
  const aE = parseDateOnly(aEnd).getTime();
  const bS = parseDateOnly(bStart).getTime();
  const bE = parseDateOnly(bEnd).getTime();
  return aS < bE && aE > bS;
}

export function isRangeAvailable(
  startISO: string,
  endISO: string,
  periods: FlexBookedPeriodLike[],
): boolean {
  return !periods.some((period) =>
    rangesOverlap(startISO, endISO, period.startDate, period.endDate),
  );
}

/**
 * Primer día (YYYY-MM-DD) desde `fromISO` (default: hoy) donde cabe una
 * estadía de stayMonths meses, buscando hasta searchHorizonMonths meses.
 */
export function findNextAvailableStart(
  periods: FlexBookedPeriodLike[],
  stayMonths: number,
  searchHorizonMonths = 18,
  fromISO?: string,
): string | null {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const from = fromISO ? parseDateOnly(fromISO) : today;
  const cursor = from > today ? from : today;

  const searchEnd = new Date(cursor);
  searchEnd.setMonth(searchEnd.getMonth() + searchHorizonMonths);

  while (cursor < searchEnd) {
    const startISO = toDateOnly(cursor);
    const endISO = addMonthsISO(startISO, stayMonths);
    if (isRangeAvailable(startISO, endISO, periods)) {
      return startISO;
    }
    cursor.setDate(cursor.getDate() + 1);
  }

  return null;
}

/**
 * Tramos libres dentro de [fromISO, toISO) dados los períodos ocupados.
 * Las fechas de fin son exclusivas (como el checkout).
 */
export function freeWindows(
  periods: FlexBookedPeriodLike[],
  fromISO: string,
  toISO: string,
): Array<{ startDate: string; endDate: string }> {
  const sorted = [...periods].sort((a, b) => a.startDate.localeCompare(b.startDate));
  const windows: Array<{ startDate: string; endDate: string }> = [];
  let cursor = fromISO;
  for (const p of sorted) {
    if (p.endDate <= cursor) continue;
    if (p.startDate >= toISO) break;
    if (p.startDate > cursor) windows.push({ startDate: cursor, endDate: p.startDate });
    cursor = p.endDate;
    if (cursor >= toISO) return windows;
  }
  if (cursor < toISO) windows.push({ startDate: cursor, endDate: toISO });
  return windows;
}
