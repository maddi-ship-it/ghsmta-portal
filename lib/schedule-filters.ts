import type { AppRole } from "@/lib/types";

export const SCHEDULE_FILTERS = [
  "all",
  "open",
  "booked",
  "unbooked",
  "waitlisted",
  "understaffed",
  "mine",
] as const;

export type ScheduleFilter = (typeof SCHEDULE_FILTERS)[number];

export const SCHEDULE_TRACK_FILTERS = [
  "competition",
  "mentorship",
  "all",
] as const;

export type ScheduleTrackFilter =
  (typeof SCHEDULE_TRACK_FILTERS)[number];

export type ScheduleView = "list" | "cards" | "monthly";

export const DEFAULT_SCHEDULE_TRACK_FILTER: ScheduleTrackFilter =
  "competition";

export const SCHEDULE_TIME_ZONE = "America/New_York";

const BOOKED_BY_DEFAULT_ROLES: ReadonlySet<AppRole> = new Set([
  "owner",
  "advisory_member",
  "adjudicator",
]);

const ALL_TRACKS_BY_DEFAULT_ROLES: ReadonlySet<AppRole> = new Set([
  "advisory_member",
  "adjudicator",
]);

export function defaultScheduleFilter(role: AppRole): ScheduleFilter {
  return BOOKED_BY_DEFAULT_ROLES.has(role) ? "booked" : "all";
}

export function resolveScheduleFilter(
  role: AppRole,
  requestedFilter: string | undefined,
): ScheduleFilter {
  if (SCHEDULE_FILTERS.some((filter) => filter === requestedFilter)) {
    return requestedFilter as ScheduleFilter;
  }

  return defaultScheduleFilter(role);
}

export function resolveScheduleTrackFilter(
  role: AppRole,
  requestedTrack: string | undefined,
): ScheduleTrackFilter {
  if (SCHEDULE_TRACK_FILTERS.some((track) => track === requestedTrack)) {
    return requestedTrack as ScheduleTrackFilter;
  }

  return defaultScheduleTrackFilter(role);
}

export function defaultScheduleTrackFilter(
  role: AppRole,
): ScheduleTrackFilter {
  return ALL_TRACKS_BY_DEFAULT_ROLES.has(role)
    ? "all"
    : DEFAULT_SCHEDULE_TRACK_FILTER;
}

export function scheduleSlotMatchesTrack(
  slotTitle: string,
  track: ScheduleTrackFilter,
) {
  if (track === "all") return true;

  const isMentorship = slotTitle.toLowerCase().includes("mentor");
  return track === "mentorship" ? isMentorship : !isMentorship;
}

export function resolveScheduleDateFilter(requestedDate: string | undefined) {
  if (!requestedDate) return null;

  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(requestedDate);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));

  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    return null;
  }

  return requestedDate;
}

export function resolveScheduleMonthFilter(requestedMonth: string | undefined) {
  if (!requestedMonth) return null;

  const match = /^(\d{4})-(\d{2})$/.exec(requestedMonth);
  if (!match) return null;

  const month = Number(match[2]);
  return month >= 1 && month <= 12 ? requestedMonth : null;
}

export function scheduleDateKey(
  startsAt: string,
  timeZone = SCHEDULE_TIME_ZONE,
) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
    .formatToParts(new Date(startsAt))
    .reduce<Record<string, string>>((result, part) => {
      if (part.type !== "literal") result[part.type] = part.value;
      return result;
    }, {});

  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function scheduleSlotMatchesDate(
  startsAt: string,
  selectedDate: string | null,
) {
  return !selectedDate || scheduleDateKey(startsAt) === selectedDate;
}

export function scheduleSlotMatchesMonth(
  startsAt: string,
  selectedMonth: string | null,
) {
  return !selectedMonth || scheduleDateKey(startsAt).startsWith(selectedMonth);
}

export function visibleScheduleSlotsForView<T>(
  slots: T[],
  options: {
    isOwner: boolean;
    page: number;
    pageSize: number;
    view: ScheduleView;
  },
) {
  if (!options.isOwner || options.view === "monthly") {
    return slots;
  }

  const page = Math.max(1, options.page);
  const start = (page - 1) * options.pageSize;
  return slots.slice(start, start + options.pageSize);
}
