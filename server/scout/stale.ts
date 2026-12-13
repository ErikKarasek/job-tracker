// Postings that left the job board while waiting in the inbox. Before this the inbox only grew:
// on 2026-11-30 it held 281 postings back to September, and 130 of them answered HTTP 404.
// Kept apart with no imports so the unit tests can load it with plain Node.

/** How many inbox postings one tick rechecks, and how often each one is looked at. */
export const RECHECK_PER_TICK = 12
export const RECHECK_EVERY_MS = 20 * 3600 * 1000

// The Labour Office links are a single-page app behind a # route, so the server answers 200 for
// any id and the page cannot tell. Its vacancies are taken as gone after this long instead.
// LinkedIn postings (from Erik's own job-alert e-mails) are not fetched by the scout at all: its
// terms forbid automated access, so they too only expire by age.
const UNVERIFIABLE = /^https:\/\/(up\.gov\.cz|(www\.)?linkedin\.com)\//
const UNVERIFIABLE_MAX_AGE_MS = 45 * 24 * 3600 * 1000

/** Whether a posting's URL can be checked by fetching it. */
export function verifiable(url: string): boolean {
  return !UNVERIFIABLE.test(url)
}

/** Whether a posting that cannot be checked is old enough to be taken as gone. */
export function expiredByAge(url: string, foundAt: string, now: number): boolean {
  return !verifiable(url) && now - Date.parse(foundAt) > UNVERIFIABLE_MAX_AGE_MS
}

/**
 * Whether an HTTP status says the posting is gone. Only 404 and 410: a 403, a 429 or a 5xx is a
 * site refusing or failing today, and some careers sites answer odd codes to every bot (466).
 * Jobs.cz answers 404 for a taken-down posting, also after redirecting to an employer's subdomain.
 */
export function goneStatus(status: number): boolean {
  return status === 404 || status === 410
}
