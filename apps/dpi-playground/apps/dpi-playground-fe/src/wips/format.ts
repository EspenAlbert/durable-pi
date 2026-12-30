// Small display helpers for the review pages.

export function age(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "";
  const minutes = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

export const lines = (start: number, end: number) =>
  end && end !== start ? `${start}-${end}` : `${start}`;

export const humanize = (value: string) => value.replaceAll("_", " ");
