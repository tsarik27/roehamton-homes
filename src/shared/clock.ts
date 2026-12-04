/**
 * Injectable clock. All times in the system are Europe/London local wall-clock
 * strings ("YYYY-MM-DDTHH:mm"). Tests pin the clock so results are reproducible.
 */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

export function fixedClock(iso: string): Clock {
  const d = new Date(iso);
  return { now: () => new Date(d) };
}

/** A clock tests can move forward to trigger scheduled jobs. */
export interface MutableClock extends Clock { set(iso: string): void; advanceMinutes(m: number): void }
export function mutableClock(iso: string): MutableClock {
  let t = new Date(iso).getTime();
  return { now: () => new Date(t), set: (s) => { t = new Date(s).getTime(); }, advanceMinutes: (m) => { t += m * 60_000; } };
}

/** Convert a London wall-clock string to a UTC ISO timestamp (handles GMT/BST). */
export function localToUtcIso(local: string): string {
  const [date, time] = local.split("T");
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  // Start from the naive UTC guess, then correct by the London offset at that instant.
  let guess = Date.UTC(y, m - 1, d, hh, mm);
  for (let i = 0; i < 2; i++) {
    const shown = toLocal(new Date(guess));
    const [sd, st] = shown.split("T");
    const [sy, sm, sdd] = sd.split("-").map(Number);
    const [sh, smin] = st.split(":").map(Number);
    guess += Date.UTC(y, m - 1, d, hh, mm) - Date.UTC(sy, sm - 1, sdd, sh, smin);
  }
  return new Date(guess).toISOString();
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Format a Date as local (London) wall-clock "YYYY-MM-DDTHH:mm". */
export function toLocal(d: Date): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
}

/** Add minutes to a local wall-clock string (DST-agnostic arithmetic on wall time). */
export function addMinutes(local: string, minutes: number): string {
  const [date, time] = local.split("T");
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d, hh, mm) + minutes * 60_000);
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}T${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}`;
}

export function addDays(localDate: string, days: number): string {
  return addMinutes(`${localDate}T00:00`, days * 1440).slice(0, 10);
}

/** 0 = Sunday ... 6 = Saturday for a local date "YYYY-MM-DD". */
export function dayOfWeek(localDate: string): number {
  const [y, m, d] = localDate.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function overlaps(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  return aStart < bEnd && bStart < aEnd;
}

export function humanDateTime(local: string): string {
  const [date, time] = local.split("T");
  const [y, m, d] = date.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const day = dt.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
  return `${day} at ${time}`;
}
