// Where Erik can get to without a car: Hradec Králové, where he lives, and Pardubice, 25 minutes
// by train. Anything else only when it is remote. Kept apart with no imports so the unit tests
// can load it with plain Node.
//
// City names, not regions: "Pardubický kraj" or "Královéhradecký kraj" alone says nothing about
// the commute (Trutnov and Ústí nad Orlicí are in them too), so a region-only posting does not pass.
const REACHABLE = /Hradec Králové|\bPardubice\b/i

/** Whether a posting is worth suggesting given where it is. Unknown places are kept. */
export function reachable(location: string | null, remote: boolean): boolean {
  if (remote) return true
  if (!location) return true
  return REACHABLE.test(location)
}

/** The Labour Office gives a postcode; its first three digits say the town. */
export function cityFromPsc(psc: string | number | null | undefined): string | null {
  const n = Number(String(psc ?? '').replace(/\s/g, '').slice(0, 3))
  if (n >= 500 && n <= 503) return 'Hradec Králové'
  if (n >= 530 && n <= 533) return 'Pardubice'
  return null
}

// The Labour Office's own codes for the two towns (RÚIAN), and their districts.
const TOWN_CODES: Record<string, string> = { 'Obec/569810': 'Hradec Králové', 'Obec/555134': 'Pardubice' }
const DISTRICT_CODES: Record<string, string> = { 'Okres/3602': 'okres Hradec Králové', 'Okres/3606': 'okres Pardubice' }

type Code = { id?: string } | null | undefined
export type MpsvPlace = {
  typMistaVykonuPrace?: Code
  obec?: Code
  okresy?: Code[] | null
  adresaText?: string | null
  pracoviste?: { adresa?: { psc?: string | number | null; obec?: Code } | null }[] | null
} | null

/**
 * Where a Labour Office vacancy is, when that is Hradec Králové or Pardubice; null for anywhere
 * else and for not saying. The vacancy names its place in one of several ways: a workplace
 * address, a town, a list of districts or free text. Until 2026-12-13 only the address was read,
 * so a vacancy given by town or district had no place at all and slipped through as unknown.
 */
export function mpsvTown(place: MpsvPlace | undefined): string | null {
  if (!place) return null
  // "Anywhere in the country" is travelling work, not a commute.
  if (place.typMistaVykonuPrace?.id?.endsWith('celaCR')) return null
  const workplaces = place.pracoviste ?? []
  for (const code of [place.obec, ...workplaces.map((p) => p.adresa?.obec)]) {
    const town = TOWN_CODES[code?.id ?? '']
    if (town) return town
  }
  for (const p of workplaces) {
    const town = cityFromPsc(p.adresa?.psc)
    if (town) return town
  }
  // A list of districts passes only when every one of them is one of the two.
  const districts = (place.okresy ?? []).map((o) => DISTRICT_CODES[o?.id ?? ''])
  if (districts.length > 0 && districts.every(Boolean)) return districts[0]
  const text = place.adresaText?.trim()
  if (text && REACHABLE.test(text)) return text
  return null
}

// Work from home every day, not a day or two a week. "Možnost home office" in a list of benefits
// is hybrid work at the employer's office, which for a vacancy in Ostrava is no use; reading it as
// remote is what let such vacancies into the inbox until 2026-12-13.
const FULLY_REMOTE =
  /((plně|výhradně|pouze|jen|zcela|kompletně|100\s*%)\s*(z domova|z domu|remote|home.?office|na dálku))|(full[\s-]*remote|fully remote|remote[\s-]*first|100\s*%\s*remote)/i

/** Whether a posting's text says the work is done from home all the time. */
export function fullyRemote(text: string | null | undefined): boolean {
  return FULLY_REMOTE.test(text ?? '')
}
