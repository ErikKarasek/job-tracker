// The job scout: finds postings on its own every morning and scores them with the agent.
//
// It works in small steps, one per call of tick(), with all state in D1. A cron fires tick()
// every five minutes through the morning (scout/wrangler.toml); each call does the first thing
// still left today and returns. Small steps because a free-plan Worker gets 10 ms of CPU per
// invocation, and because a step that fails is simply picked up again by the next one.
//
// Order of work each day: every search once, then the agent on queued postings up to a daily
// cap, then one digest e-mail. Nothing reaches the board without Erik: scored postings wait in
// the inbox for him to accept or dismiss.
import { overBudget, recordSpend } from '../ai/budget'
import type { Llm } from '../ai/chat'
import { fetchJobPosting } from '../agent/tools'
import type { Env } from '../types'
import { sendDigest, sendMail } from './email'
import { PRECISE_FROM, parseSalary, scoreFit } from './score'
import { draftFollowups, listFollowups } from '../followup/followup'
import { fetchMpsv } from './mpsv'
import { reachable } from './commute'
import { sendBrief, telegramReady, type TelegramEnv } from './telegram'
import { CAREER_PAGES, fetchCareerPage } from './careers'
import { BOARDS, fetchBoard } from './boards'
import { RECHECK_EVERY_MS, RECHECK_PER_TICK, expiredByAge, goneStatus, verifiable } from './stale'
import { briefText, getBrief } from '../interview/brief'
import { MAX_PAGES, PAGE_SIZE, PLACES, SOURCES, looksLikeIt, parseResults, searchUrl, triage, type Place, type Source } from './search'

// A score costs ~20 neurons (score.ts), so thirty a day is ~600, a fraction of the 10 000 the
// plan includes. The cap is for the queue's first days, when it holds a hundred and more.
const DAILY_AGENT_RUNS = 30

export type TickResult = { step: 'remind' | 'search' | 'score' | 'followup' | 'digest' | 'recheck' | 'idle'; detail: string }
export type ScoutEnv = Env & TelegramEnv & Llm & { RESEND_API_KEY?: string; NOTIFY_EMAIL?: string; DIGEST_EMAIL?: string }

/** Prague-local calendar day, so "today" turns over at midnight here, not in UTC. */
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Prague' })

export async function tick(env: ScoutEnv): Promise<TickResult> {
  const day = today()
  const log = (await env.DB.prepare('SELECT step, at FROM scout_log WHERE day = ?').bind(day).all<{ step: string; at: string }>()).results
  const done = new Set(log.map((r) => r.step))
  // Hitting the AI limit pauses scoring for an hour, not for the day: on 2026-09-25 a morning
  // mark kept the scout idle all day, long after the plan upgrade had lifted the limit.
  const quotaAt = log.find((r) => r.step === 'quota')?.at
  const paused = quotaAt !== undefined && Date.now() - Date.parse(quotaAt) < 60 * 60 * 1000
  const pause = () =>
    env.DB.prepare('INSERT OR REPLACE INTO scout_log (day, step, at) VALUES (?, ?, ?)').bind(day, 'quota', new Date().toISOString()).run()
  const mark = (step: string) =>
    env.DB.prepare('INSERT OR IGNORE INTO scout_log (day, step, at) VALUES (?, ?, ?)').bind(day, step, new Date().toISOString()).run()

  // 0. The day before an interview, its brief goes out (Telegram, or e-mail). Cheap, so it comes first.
  const tomorrow = new Date(Date.now() + 24 * 3600 * 1000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Prague' })
  const upcoming = await env.DB.prepare(
    "SELECT id, company, role, job_url FROM applications WHERE interview_at = ? AND stage = 'interview'",
  )
    .bind(tomorrow)
    .all<{ id: string; company: string; role: string; job_url: string | null }>()
  for (const card of upcoming.results) {
    const step = `remind:${card.id}`
    if (done.has(step)) continue
    await mark(step)
    const brief = await getBrief(env.DB, card.id)
    // Telegram when it is set up, like the rest of the job hunt; e-mail otherwise.
    if (telegramReady(env)) {
      try {
        const sent = await sendBrief(env, card, brief?.status === 'ready' ? brief.brief : null)
        return { step: 'remind', detail: `interview reminder for ${card.company}: ${sent}` }
      } catch (err) {
        console.error(`[scout] brief to Telegram failed, falling back to e-mail: ${String(err)}`)
      }
    }
    const body =
      brief?.status === 'ready' && brief.brief
        ? briefText(brief.brief)
        : 'Podklady k pohovoru zatím nejsou hotové. Otevři kartu v Job Trackeru a nech je napsat.'
    const sent = await sendMail(env, `Zítra pohovor: ${card.role}, ${card.company}`, `${body}\n\n${card.job_url ?? ''}`)
    return { step: 'remind', detail: `interview reminder for ${card.company}: ${sent}` }
  }

  // 1. The next results page not yet read today. Page n+1 only when page n came back full.
  for (const source of SOURCES) {
    for (const place of PLACES) {
      for (let page = 1; page <= MAX_PAGES; page++) {
        const step = `search:${source.key}:${place}:${page}`
        if (done.has(step)) continue
        if (page > 1 && !done.has(`search:${source.key}:${place}:${page - 1}:full`)) break
        // Marked first: a search that keeps failing is skipped for today, not retried every tick.
        await mark(step)
        try {
          const { cards, added } = await search(env, source, place, page)
          if (cards >= PAGE_SIZE) await mark(`${step}:full`)
          return { step: 'search', detail: `${source.label} (${place}) page ${page}: ${cards} found, ${added} new` }
        } catch (err) {
          return { step: 'search', detail: `${source.label} (${place}) page ${page} failed: ${String(err)}` }
        }
      }
    }
  }

  // 1b. The Labour Office's vacancies from yesterday (its daily file appears in the evening).
  const yesterday = new Date(Date.now() - 86_400_000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Prague' })
  const mpsvStep = `search:mpsv:${yesterday}`
  if (!done.has(mpsvStep)) {
    await mark(mpsvStep)
    try {
      const found = await fetchMpsv(yesterday)
      const added = await insertFound(
        env,
        found.map((f) => ({ ...f, query: 'Úřad práce' })),
      )
      return { step: 'search', detail: `Úřad práce ${yesterday}: ${found.length} IT vacancies, ${added} new` }
    } catch (err) {
      return { step: 'search', detail: `Úřad práce ${yesterday} failed: ${String(err)}` }
    }
  }

  // 1c. Careers pages of employers nearby, each read once a day.
  for (const page of CAREER_PAGES) {
    const step = `search:career:${page.key}`
    if (done.has(step)) continue
    await mark(step)
    try {
      const listed = await fetchCareerPage(page)
      const found = 'itOnly' in page ? listed.filter((f) => looksLikeIt(f.title)) : listed
      const added = await insertFound(env, found.map((f) => ({ ...f, query: `Kariéra: ${page.company}` })))
      return { step: 'search', detail: `${page.company} careers: ${found.length} postings, ${added} new` }
    } catch (err) {
      return { step: 'search', detail: `${page.company} careers failed: ${String(err)}` }
    }
  }

  // 1d. Other job boards (boards.ts): StartupJobs, Profesia and Easy-práce, each read once a day.
  for (const board of BOARDS) {
    const step = `search:board:${board.key}`
    if (done.has(step)) continue
    try {
      // Easy-práce's IT field also lists factory and quality jobs; keep the titles that read as IT,
      // as for a careers page.
      const listed = await fetchBoard(board)
      const found = board.key.startsWith('easyprace') ? listed.filter((f) => looksLikeIt(f.title)) : listed
      const added = await insertFound(env, found.map((f) => ({ ...f, query: board.label })))
      // Marked on success only: a failed board is tried again on the next tick, and the boards
      // after it are not held up by it.
      await mark(step)
      return { step: 'search', detail: `${board.label}: ${found.length} postings, ${added} new` }
    } catch (err) {
      console.error(`[scout] ${board.label} failed, trying the next board: ${String(err)}`)
    }
  }

  // 2. Score queued postings, best first, while today's runs last. A score is quick and cheap
  // (score.ts), so one tick scores up to three; pages that cannot be read cost nothing and are
  // moved past, up to eight postings a tick in all.
  const runsToday = [...done].filter((s) => s.startsWith('score:')).length
  const budget = runsToday < DAILY_AGENT_RUNS && !paused ? await overBudget(env.DB, 'scout') : null
  if (budget) {
    await pause()
    return { step: 'score', detail: budget }
  }
  if (runsToday < DAILY_AGENT_RUNS && !paused) {
    const scored: string[] = []
    for (let i = 0; i < 8 && scored.length < 3 && runsToday + scored.length < DAILY_AGENT_RUNS; i++) {
      const next = await env.DB.prepare(
        "SELECT id, job_url, title FROM suggestions WHERE status = 'queued' ORDER BY priority DESC, found_at ASC LIMIT 1",
      ).first<{ id: string; job_url: string; title: string }>()
      if (!next) break
      const runStep = `score:${next.id}`
      try {
        if (await score(env, next.id, next.job_url, () => mark(runStep))) scored.push(next.title)
      } catch (err) {
        // The day's Workers AI allocation is shared with the portfolio assistant and can run out
        // before the scout's own cap. Then stop scoring for today, and give back the run the
        // failed attempt took, rather than burning a run per tick on the same error.
        if (String(err).includes('4006')) {
          await env.DB.prepare('DELETE FROM scout_log WHERE day = ? AND step = ?').bind(day, runStep).run()
          await pause()
          return { step: 'score', detail: 'The Workers AI limit is reached; scoring pauses for an hour and tries again.' }
        }
        // Any other failure (a reply that is not the JSON asked for): put the posting in the inbox
        // unscored, so it is neither lost nor retried on every tick.
        await env.DB.prepare(`UPDATE suggestions SET status = 'new', fit_summary = ?, scored_at = ? WHERE id = ?`)
          .bind(`Not scored: ${String(err).slice(0, 150)}`, new Date().toISOString(), next.id)
          .run()
      }
    }
    if (scored.length > 0) return { step: 'score', detail: scored.join(' · ') }
    // Only unreadable pages this tick: carry on next tick while anything is left to score.
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM suggestions WHERE status = 'queued'").first<{ n: number }>()
    if ((left?.n ?? 0) > 0) return { step: 'score', detail: 'unreadable postings moved to the inbox' }
  }

  // While scoring is paused and the morning window (until 08:55 UTC) still has room, hold the
  // digest: it should carry scores, and a paused hour usually ends inside the window.
  if (paused && !done.has('digest') && new Date().getUTCHours() < 8) {
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM suggestions WHERE status = 'queued'").first<{ n: number }>()
    if ((left?.n ?? 0) > 0) return { step: 'idle', detail: 'Scoring is paused for an hour (AI limit); the digest waits for it.' }
  }

  // 2b. Follow-ups for applications gone quiet, drafted once a day before the digest so it can
  // carry them. Cheap (a short note each), and skipped while the AI is paused.
  if (!done.has('followups') && !paused && !(await overBudget(env.DB, 'followup'))) {
    await mark('followups')
    try {
      const n = await draftFollowups(env)
      return { step: 'followup', detail: `${n} follow-up draft${n === 1 ? '' : 's'} written` }
    } catch (err) {
      return { step: 'followup', detail: `follow-ups failed: ${String(err)}` }
    }
  }

  // 3. The digest, once, if today turned anything up.
  if (!done.has('digest')) {
    await mark('digest')
    // The same news (and the quota note) arrives at 10:00 as the Telegram digest from job-mail.
    // Interview briefs (step 0) still go by e-mail.
    if (env.DIGEST_EMAIL === 'off') return { step: 'digest', detail: 'digest e-mail off, Telegram digest instead' }
    const followups = (await listFollowups(env.DB)).filter((f) => f.createdAt >= `${day}T00:00:00`)
    const followupText = followups.length
      ? `\nPŘIPOMEŇ SE (návrhy zpráv jsou v Inboxu, pošli je sám):\n${followups.map((f) => `- ${f.role}, ${f.company}${f.kind === 'interview' ? ' (po pohovoru)' : ''}`).join('\n')}\n`
      : ''
    const fresh = await env.DB.prepare(
      "SELECT title, company, location, remote, job_url, fit_score, fit_summary FROM suggestions WHERE status = 'new' AND scored_at >= ? ORDER BY priority = 0, fit_score DESC",
    )
      .bind(`${day}T00:00:00`)
      .all<DigestRow>()
    if (fresh.results.length === 0) {
      // Nothing scored. If that is because the allocation ran out, the morning still found
      // postings and silence would read as "the scout is broken" — so send what is waiting,
      // unscored, rather than nothing at all.
      if (!done.has('quota')) {
        if (!followupText) return { step: 'digest', detail: 'nothing new today, no e-mail' }
        const sent = await sendMail(env, `Připomeň se u ${followups.length} ${followups.length === 1 ? 'přihlášky' : 'přihlášek'}`, `${followupText}\nInbox: https://job-tracker-10s.pages.dev\n`)
        return { step: 'digest', detail: `follow-ups only: ${sent}` }
      }
      const waiting = await env.DB.prepare(
        "SELECT title, company, location, remote, job_url FROM suggestions WHERE status = 'queued' ORDER BY priority DESC, found_at ASC LIMIT 10",
      ).all<{ title: string; company: string | null; location: string | null; remote: number; job_url: string }>()
      if (waiting.results.length === 0) return { step: 'digest', detail: 'nothing queued, no e-mail' }
      const list = waiting.results
        .map((r) => `${r.title}\n${[r.company, r.location, r.remote ? 'z domova' : null].filter(Boolean).join(' · ')}\n${r.job_url}`)
        .join('\n\n')
      const sent = await sendMail(
        env,
        'Scout dnes nestihl hodnotit (došel denní limit AI)',
        `Denní příděl Workers AI je vyčerpaný, takže dnešní nabídky zůstaly neohodnocené. Hodnocení pokračuje zítra.\n\nCo čeká ve frontě (nejslibnější nahoře):\n\n${list}\n\nCelá fronta je v Inboxu: https://job-tracker-10s.pages.dev\n`,
      )
      return { step: 'digest', detail: `unscored digest: ${sent}` }
    }
    const sent = await sendDigest(env, fresh.results, followupText)
    return { step: 'digest', detail: sent }
  }

  // 4. With the rest of the morning, recheck the inbox: a posting taken down since the scout found
  // it leaves the inbox. A dozen a tick, each one about once a day.
  const rechecked = await recheckInbox(env)
  if (rechecked) return { step: 'recheck', detail: rechecked }

  return { step: 'idle', detail: 'everything for today is done' }
}

async function recheckInbox(env: Env): Promise<string | null> {
  const now = Date.now()
  const at = new Date(now).toISOString()
  const due = new Date(now - RECHECK_EVERY_MS).toISOString()
  const { results: rows } = await env.DB.prepare(
    "SELECT id, job_url, found_at FROM suggestions WHERE status = 'new' AND (checked_at IS NULL OR checked_at < ?) ORDER BY checked_at IS NOT NULL, checked_at LIMIT ?",
  )
    .bind(due, RECHECK_PER_TICK)
    .all<{ id: string; job_url: string; found_at: string }>()
  if (rows.length === 0) return null
  const gone = await Promise.all(
    rows.map(async (r) => {
      if (!verifiable(r.job_url)) return expiredByAge(r.job_url, r.found_at, now)
      try {
        const res = await fetch(r.job_url, {
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; JobTrackerScout/1.0)', 'Accept-Language': 'cs' },
          redirect: 'follow',
          signal: AbortSignal.timeout(8_000),
        })
        // Only the status matters; reading the page would spend the tick's few milliseconds of CPU.
        await res.body?.cancel()
        return goneStatus(res.status)
      } catch {
        // A timeout or a network error says nothing about the posting; it is looked at again tomorrow.
        return false
      }
    }),
  )
  await env.DB.batch(
    rows.map((r, i) =>
      gone[i]
        ? env.DB.prepare("UPDATE suggestions SET status = 'skipped', gone_at = ?1, checked_at = ?1 WHERE id = ?2 AND status = 'new'").bind(at, r.id)
        : env.DB.prepare('UPDATE suggestions SET checked_at = ? WHERE id = ?').bind(at, r.id),
    ),
  )
  const n = gone.filter(Boolean).length
  return `${rows.length} inbox postings rechecked, ${n} taken down`
}

export type DigestRow = {
  title: string
  company: string | null
  location: string | null
  remote: number
  job_url: string
  fit_score: number | null
  fit_summary: string | null
}

async function search(env: Env, source: Source, place: Place, page: number) {
  const res = await fetch(searchUrl(source, place, page), {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; JobTrackerScout/1.0)', 'Accept-Language': 'cs' },
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`Jobs.cz search answered HTTP ${res.status}`)
  const found = parseResults(await res.text(), place)
  const added = await insertFound(env, found.map((f) => ({ ...f, query: source.label })))
  return { cards: found.length, added }
}

export type Candidate = {
  url: string
  title: string
  company: string | null
  location: string | null
  remote: boolean
  query: string
  salaryMin?: number | null
  salaryMax?: number | null
  /** The posting itself, when the source hands it over (the Labour Office); scored from this. */
  text?: string
}

/**
 * Queues what a source found, minus what is on the board or already suggested. Returns how many.
 * `unscored`: put them straight in the inbox with this note instead of queueing them for a score,
 * for a source whose pages the scout must not fetch (LinkedIn, see /api/suggestions/import).
 */
export async function insertFound(env: Env, found: Candidate[], opts: { unscored?: string } = {}) {
  const now = new Date().toISOString()
  // Already on the board, by URL: nothing to suggest.
  const onBoard = new Set(
    (await env.DB.prepare('SELECT job_url FROM applications WHERE job_url IS NOT NULL').all<{ job_url: string }>()).results.map((r) =>
      r.job_url,
    ),
  )
  // Companies repost the same role under a new id, and post it on both sources; one suggestion
  // per title and company is enough.
  // Keyed on letters and digits only: a careers page writes "FPGA / RFSoC" where Jobs.cz has
  // "FPGA/RFSoC".
  const key = (title: string, company: string | null) => `${title} | ${company ?? ''}`.toLowerCase().replace(/[^\p{L}\p{N}|+#]+/gu, '')
  // A posting found taken down (stale.ts) does not count: the same role posted again is open again.
  const known = new Set(
    (await env.DB.prepare('SELECT title, company FROM suggestions WHERE gone_at IS NULL').all<{ title: string; company: string | null }>()).results.map((r) =>
      key(r.title, r.company),
    ),
  )
  const inserts = found
    .filter((f) => !EXCLUDED_COMPANIES.test(f.company ?? ''))
    // Too far without a car (see commute.ts); dropped before it costs an agent run.
    .filter((f) => reachable(f.location, f.remote))
    .filter((f) => !onBoard.has(f.url))
    .filter((f) => {
      const k = key(f.title, f.company)
      if (known.has(k)) return false
      known.add(k)
      return true
    })
    .map((f) =>
      env.DB.prepare(
        `INSERT OR IGNORE INTO suggestions (id, job_url, title, company, location, remote, query, status, priority, salary_min, salary_max, posting_text, found_at, fit_summary, scored_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        crypto.randomUUID(),
        f.url,
        f.title,
        f.company,
        f.location,
        f.remote ? 1 : 0,
        f.query,
        ...triaged(f.title, opts.unscored),
        f.salaryMin ?? null,
        f.salaryMax ?? null,
        f.text ?? null,
        now,
        opts.unscored ?? null,
        // Both digests count a posting as new today by scored_at; an unscored import is as scored as it gets.
        opts.unscored ? now : null,
      ),
    )
  if (inserts.length === 0) return 0
  const results = await env.DB.batch(inserts)
  return results.reduce((n, r) => n + (r.meta.changes ?? 0), 0)
}

// Employers never to suggest, on any source. Unicorn: added 2026-10-05 while Erik worked there; he left
// in November 2026 and asked to keep it out anyway.
const EXCLUDED_COMPANIES = /\bunicorn\b/i

function triaged(title: string, unscored?: string): [string, number] {
  const t = triage(title)
  return [t.skip ? 'skipped' : unscored ? 'new' : 'queued', t.priority]
}

// Share of postings the small model rates below PRECISE_FROM that Mistral scores anyway (above).
const AUDIT_RATE = 0.1

async function logAudit(env: Env, id: string, small: number, precise: number) {
  const day = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Prague' })
  await env.DB.prepare('INSERT OR IGNORE INTO scout_log (day, step, at) VALUES (?, ?, ?)')
    .bind(day, `audit:${id}:${small}:${precise}`, new Date().toISOString())
    .run()
}

/** Returns whether the agent ran; `countRun` is called just before it does. */
async function score(env: ScoutEnv, id: string, url: string, countRun: () => Promise<unknown>): Promise<boolean> {
  const now = new Date().toISOString()
  // A source that handed the posting over (the Labour Office) is scored from that text.
  const held = await env.DB.prepare('SELECT posting_text FROM suggestions WHERE id = ?').bind(id).first<{ posting_text: string | null }>()
  // Otherwise read the page before involving the model: half the postings in testing were company
  // pages drawn with JavaScript, and asking the agent to find that out cost a turn each time.
  const page = held?.posting_text ? { ok: true as const, text: held.posting_text } : await fetchJobPosting({ url })
  if (!page.ok) {
    // A posting taken down since the search found it is not worth a look.
    const gone = /HTTP (404|410)\b/.test(page.reason)
    await env.DB.prepare(`UPDATE suggestions SET status = ?, fit_summary = ?, scored_at = ? WHERE id = ?`)
      .bind(
        gone ? 'skipped' : 'new',
        gone ? 'Not scored: the posting has been taken down.' : 'Not scored: the posting page cannot be read automatically. Open it to judge it yourself.',
        now,
        id,
      )
      .run()
    console.log(`[scout] ${url}: unreadable, no agent run`)
    return false
  }
  await countRun()
  // A small model judges the fit; code reads the salary (see score.ts for why). The cover
  // letter is written with the better model only when Erik opens the suggestion and asks.
  let fit = await scoreFit(env, page.text)
  let neurons = fit.neurons
  // Promising postings get the second, stricter opinion (score.ts explains the two tiers). A random
  // tenth of the rest get it too: a good posting the small model underrates would otherwise never be
  // seen by Mistral, and nobody would know. Those checks are logged (audit:<id>:<small>:<mistral>)
  // to measure how often that happens, and a posting Mistral rates 65+ is rescued by its score.
  const promising = fit.modelScore >= PRECISE_FROM
  const audit = !promising && Math.random() < AUDIT_RATE
  if (promising || audit) {
    const small = fit.modelScore
    fit = await scoreFit(env, page.text, true)
    neurons += fit.neurons
    if (audit) await logAudit(env, id, small, fit.fitScore)
  }
  const { fitScore, fitSummary } = fit
  await recordSpend(env.DB, 'scout', neurons)
  const salary = parseSalary(page.text)
  await env.DB.prepare(
    // coalesce: a salary the source gave as a number (the Labour Office) is kept, not blanked.
    `UPDATE suggestions SET status = 'new', fit_score = ?, fit_summary = ?, salary_min = coalesce(?, salary_min), salary_max = coalesce(?, salary_max), scored_at = ? WHERE id = ?`,
  )
    .bind(fitScore, fitSummary, salary.min, salary.max, now, id)
    .run()
  console.log(`[scout] scored ${url}: ${fitScore}, ${neurons} neurons`)
  return true
}
