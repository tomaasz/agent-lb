// Older usage snapshots only carry the calendar label shown by Muse.
const MONTHS = [
  /^(?:jan(?:uary)?|sty(?:cznia|czeń)?)$/i,
  /^(?:feb(?:ruary)?|lut(?:ego|y)?)$/i,
  /^(?:mar(?:ch|ca|zec)?)$/i,
  /^(?:apr(?:il)?|kwi(?:etnia|ecień)?)$/i,
  /^(?:may|maj(?:a)?)$/i,
  /^(?:jun(?:e)?|cze(?:rwca|rwiec)?)$/i,
  /^(?:jul(?:y)?|lip(?:ca|iec)?)$/i,
  /^(?:aug(?:ust)?|sie(?:rpnia|rpień)?)$/i,
  /^(?:sep(?:t(?:ember)?)?|wrz(?:eśnia|esień)?)$/i,
  /^(?:oct(?:ober)?|pa[źz](?:dziernika|dziernik)?)$/i,
  /^(?:nov(?:ember)?|lis(?:topada|topad)?)$/i,
  /^(?:dec(?:ember)?|gru(?:dnia|dzień)?)$/i,
];

export function getMuseResetTime(account) {
  const explicit = Date.parse(account.tokenLimitResetAt);
  const usage = account.usage;
  const label = usage?.weeklyResetsText?.trim() || '';
  const monthFirst = /^([a-z]+)\s+(\d{1,2})(?:,?\s+(\d{4}))?$/i.exec(label);
  const dayFirst = /^(\d{1,2})\s+([a-ząćęłńóśźż]+)\.?(?:\s+(\d{4}))?$/i.exec(label);
  if (!monthFirst && !dayFirst) return explicit;
  const monthLabel = monthFirst?.[1] || dayFirst?.[2];
  const month = MONTHS.findIndex((pattern) => pattern.test(monthLabel));
  const day = Number(monthFirst?.[2] || dayFirst?.[1]);
  if (month < 0 || day < 1 || day > 31) return explicit;
  let year = Number(monthFirst?.[3] || dayFirst?.[3]);
  if (!year) {
    const checked = new Date(Date.parse(usage.checkedAt || account.lastCheckedAt || account.sessionUpdatedAt));
    if (!Number.isFinite(checked.getTime())) return explicit;
    year = checked.getUTCFullYear();
    const monthDifference = month - checked.getUTCMonth();
    if (monthDifference < -6) year += 1;
    if (monthDifference > 6) year -= 1;
  }
  const date = new Date(Date.UTC(year, month, day));
  if (date.getUTCMonth() !== month) return explicit;
  // Older bridges could advance a stale date-only label to next year. The
  // weekly label and the one-year rollover identify that persisted value.
  const nextYearDay = Date.UTC(year + 1, month, day);
  if (explicit >= nextYearDay && explicit < nextYearDay + 86_400_000) {
    return date.getTime() + (explicit - nextYearDay);
  }
  return Number.isFinite(explicit) ? explicit : date.getTime();
}
