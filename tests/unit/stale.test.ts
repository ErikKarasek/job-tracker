// Rechecking inbox postings (server/scout/stale.ts). Run with: npm run test:unit
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { expiredByAge, goneStatus, verifiable } from '../../server/scout/stale.ts'

const day = 24 * 3600 * 1000
const now = Date.parse('2026-11-30T08:00:00Z')

test('only 404 and 410 mean taken down', () => {
  assert.ok(goneStatus(404))
  assert.ok(goneStatus(410))
  for (const s of [200, 403, 429, 466, 500, 503]) assert.ok(!goneStatus(s), String(s))
})

test('Labour Office links cannot be checked, the rest can', () => {
  assert.ok(!verifiable('https://up.gov.cz/volna-mista-v-cr#/volna-mista-detail/67242638'))
  assert.ok(verifiable('https://www.jobs.cz/rpd/2001442538/'))
  assert.ok(verifiable('https://www.startupjobs.cz/nabidka/12345/x'))
})

test('a Labour Office posting expires by age, a checkable one never does', () => {
  const up = 'https://up.gov.cz/volna-mista-v-cr#/volna-mista-detail/1'
  assert.ok(!expiredByAge(up, new Date(now - 30 * day).toISOString(), now))
  assert.ok(expiredByAge(up, new Date(now - 50 * day).toISOString(), now))
  assert.ok(!expiredByAge('https://www.jobs.cz/rpd/1/', new Date(now - 90 * day).toISOString(), now))
})
