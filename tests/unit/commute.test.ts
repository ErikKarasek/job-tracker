// The commute filter: Hradec Králové and Pardubice, or remote. Run with: npm run test:unit
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cityFromPsc, fullyRemote, mpsvTown, reachable } from '../../server/scout/commute.ts'

test('Hradec Králové and Pardubice pass, districts included', () => {
  assert.ok(reachable('Hradec Králové – Pouchov', false))
  assert.ok(reachable('Pardubice – Staré Čívice', false))
  assert.ok(reachable('Pardubice', false))
})

test('towns an hour away do not, unless remote', () => {
  assert.ok(!reachable('Trutnov – Dolní Staré Město', false))
  assert.ok(!reachable('Nymburk', false))
  assert.ok(!reachable('Ústí nad Orlicí', false))
  assert.ok(reachable('Praha – Nové Město', true))
})

test('a region alone is not a town', () => {
  assert.ok(!reachable('Pardubický kraj', false))
  assert.ok(!reachable('Královéhradecký kraj', false))
  assert.ok(!reachable('celá ČR', false))
})

test('an unknown place is kept', () => {
  assert.ok(reachable(null, false))
})

test('the Labour Office postcode names the town', () => {
  assert.equal(cityFromPsc('500 03'), 'Hradec Králové')
  assert.equal(cityFromPsc(53002), 'Pardubice')
  assert.equal(cityFromPsc('541 01'), null, 'Trutnov')
  assert.equal(cityFromPsc(null), null)
})

test('the Labour Office place: town code, postcode or district', () => {
  assert.equal(mpsvTown({ typMistaVykonuPrace: { id: 'TypMistaVykonuPrace/obec' }, obec: { id: 'Obec/555134' } }), 'Pardubice')
  assert.equal(mpsvTown({ pracoviste: [{ adresa: { psc: '50002', obec: { id: 'Obec/569810' } } }] }), 'Hradec Králové')
  assert.equal(mpsvTown({ okresy: [{ id: 'Okres/3602' }] }), 'okres Hradec Králové')
  assert.equal(mpsvTown({ adresaText: 'Pardubice, Pernerova' }), 'Pardubice, Pernerova')
})

test('the Labour Office place: anywhere else is no town', () => {
  assert.equal(mpsvTown({ obec: { id: 'Obec/554821' } }), null, 'Ostrava')
  assert.equal(mpsvTown({ pracoviste: [{ adresa: { psc: '70200' } }] }), null, 'Ostrava')
  assert.equal(mpsvTown({ okresy: [{ id: 'Okres/3602' }, { id: 'Okres/3610' }] }), null, 'Hradec Králové or Trutnov')
  assert.equal(mpsvTown({ typMistaVykonuPrace: { id: 'TypMistaVykonuPrace/celaCR' }, okresy: [{ id: 'Okres/3602' }] }), null)
  assert.equal(mpsvTown({ typMistaVykonuPrace: { id: 'TypMistaVykonuPrace/neurceno' } }), null)
  assert.equal(mpsvTown(null), null)
})

test('hybrid work is not remote', () => {
  assert.ok(!fullyRemote('Flexibilní pracovní doba a možnost home office.'))
  assert.ok(!fullyRemote('pružnou pracovní dobu, možnost občasné práce z domova'))
  assert.ok(!fullyRemote('Home office po dohodě bez omezení počtu dnů'))
  assert.ok(!fullyRemote(null))
  assert.ok(fullyRemote('Práce plně z domova, kancelář nemáme.'))
  assert.ok(fullyRemote('Full remote, CZ/EN'))
  assert.ok(fullyRemote('100% remote'))
})
