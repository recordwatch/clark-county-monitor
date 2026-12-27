// Parser and end-to-end tests. The end-to-end tests run the real scrape.js
// against saved pages (ROSTER_HTML_FILE / RELEASES_HTML_FILE, SKIP_CHARGES)
// in a throwaway DATA_DIR, so they never touch ./data or the network.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseRoster, parseReleases, parseChargesTable,
  ROSTER_HEADERS, RELEASE_HEADERS, CHARGE_HEADERS
} from '../scrapers/clark.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ── Page builders (same markup shape as the live pages, made-up people) ──────

const th = headers => headers.map(h => `<th>${h}</th>`).join('');
const td = cells => cells.map(c => `<td>${c}</td>`).join('');

function rosterPage(people, headers = ROSTER_HEADERS) {
  const rows = people.map(p => `<tr>${td([p.cfn, p.name, p.bookDate ?? '9/22/2026', p.location ?? 'E', p.release ?? '', p.charge ?? 'THEFT-3'])}</tr>`);
  return `<html><body><table id="inmate-table"><thead><tr>${th(headers)}</tr></thead><tbody>${rows.join('')}</tbody></table></body></html>`;
}

// Clark writes "Release&nbsp;Date" in the header and non-breaking spaces in times.
function releasesPage(rows, headers = RELEASE_HEADERS.map(h => h.replace(' ', '&nbsp;'))) {
  const body = rows.map(r => `<tr>${td([r.cfn, r.name, r.bookDate ?? '9/22/2026', r.releasedAt, r.status ?? 'RELEASED'])}</tr>`);
  return `<html><body><table id="release-table"><thead><tr>${th(headers)}</tr></thead><tbody>${body.join('')}</tbody></table></body></html>`;
}

const person = (n, extra = {}) => ({ cfn: String(100000 + n), name: `LAST${n}, FIRST`, ...extra });

// ── Parser: header checks ────────────────────────────────────────────────────

test('roster with the expected headers parses', () => {
  const r = parseRoster(rosterPage([person(1), person(2, { bookDate: '' })]));
  assert.equal(r.length, 2);
  assert.equal(r[0].bookedAt, '2026-09-22');
  assert.equal(r[1].bookedAt, null, 'blank book date stays null');
});

test('roster headers renamed, reordered, added or missing: throws', () => {
  const cases = {
    renamed: ROSTER_HEADERS.map(h => (h === 'Book Date' ? 'Booking Date' : h)),
    reordered: ['Name', 'CFN', ...ROSTER_HEADERS.slice(2)],
    added: [...ROSTER_HEADERS, 'Bail'],
    missing: ROSTER_HEADERS.slice(0, -1),
    none: []
  };
  for (const [name, headers] of Object.entries(cases)) {
    assert.throws(() => parseRoster(rosterPage([person(1)], headers)), /Roster: column headers changed/, name);
  }
  assert.throws(() => parseRoster('<html><body>Site maintenance</body></html>'), /Roster: column headers changed/, 'placeholder page');
});

test('releases: non-breaking spaces in header and time are handled; changed headers throw', () => {
  const r = parseReleases(releasesPage([{ cfn: '100001', name: 'X', releasedAt: '12/1/2026&nbsp;12:21&nbsp;AM' }]));
  assert.equal(r[0].releasedAt, '2026-12-01T00:21:00');
  assert.throws(() => parseReleases(releasesPage([], ['CFN', 'Name', 'Release Date', 'Book Date', 'Status'])), /Recent Releases: column headers changed/);
});

test('charges: expected headers parse; changed headers throw', () => {
  const row = td(['46.61.504(5)', '1', 'GM', 'VPD', 'D2', '4/7/2026 08:30 AM', 'PHYSICAL CONTROL', '6A0111120', 'CASH', '$1,000.00', '']);
  const table = headers => `<table><thead><tr>${th(headers)}</tr></thead><tbody><tr>${row}</tr></tbody></table>`;
  const c = parseChargesTable(table(CHARGE_HEADERS));
  assert.equal(c[0].description, 'PHYSICAL CONTROL');
  assert.equal(c[0].bailAmount, 1000);
  assert.throws(() => parseChargesTable(table(CHARGE_HEADERS.slice(1))), /Charges: column headers changed/);
});

// ── End to end ───────────────────────────────────────────────────────────────

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clark-test-')); });

function run(roster, releases = releasesPage([])) {
  fs.writeFileSync(path.join(dir, 'roster.html'), roster);
  fs.writeFileSync(path.join(dir, 'releases.html'), releases);
  return new Promise(resolve => {
    execFile(process.execPath, [path.join(ROOT, 'scrape.js')], {
      env: {
        ...process.env,
        DATA_DIR: path.join(dir, 'data'),
        ROSTER_HTML_FILE: path.join(dir, 'roster.html'),
        RELEASES_HTML_FILE: path.join(dir, 'releases.html'),
        SKIP_CHARGES: '1'
      }
    }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: stdout + stderr }));
  });
}
const log = () => JSON.parse(fs.readFileSync(path.join(dir, 'data', 'change_log.json'), 'utf8'));
const byCfn = cfn => log().find(e => e.cfn === cfn);

test('changed roster headers: run fails and data is untouched', async () => {
  const people = [1, 2, 3].map(n => person(n));
  assert.equal((await run(rosterPage(people))).code, 0);
  const before = fs.readFileSync(path.join(dir, 'data', 'change_log.json'), 'utf8');
  const r = await run(rosterPage(people, ['Name', 'CFN', ...ROSTER_HEADERS.slice(2)]));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Roster: column headers changed/);
  assert.equal(fs.readFileSync(path.join(dir, 'data', 'change_log.json'), 'utf8'), before);
});

test('changed Recent Releases headers: run still succeeds, release falls back to observed', async () => {
  const people = [1, 2, 3].map(n => person(n));
  assert.equal((await run(rosterPage(people))).code, 0);
  const bad = releasesPage([{ cfn: people[2].cfn, name: 'X', releasedAt: '12/1/2026 1:00 AM' }], ['CFN', 'Name', 'Status']);
  const r = await run(rosterPage(people.slice(0, 2)), bad);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Recent Releases: column headers changed/);
  assert.equal(byCfn(people[2].cfn).releaseSource, 'observed');
});

test('released booking that reappears: back in custody, the undone release is kept', async () => {
  const people = [1, 2, 3].map(n => person(n));
  assert.equal((await run(rosterPage(people))).code, 0);
  const gone = people[2];
  const rel = releasesPage([{ cfn: gone.cfn, name: gone.name, releasedAt: '12/1/2026 3:06 AM' }]);
  assert.equal((await run(rosterPage(people.slice(0, 2)), rel)).code, 0);
  assert.equal(byCfn(gone.cfn).status, 'released');
  assert.equal(byCfn(gone.cfn).releaseSource, 'official');

  const r = await run(rosterPage(people));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /REAPPEARED: LAST3, FIRST \(100003\), release at 2026-12-01T03:06:00 undone/);
  const e = byCfn(gone.cfn);
  assert.equal(e.status, 'in_custody');
  assert.equal(e.releasedAt, null);
  assert.equal(e.releaseReversals.length, 1);
  assert.deepEqual(
    { ...e.releaseReversals[0], reversedAt: undefined },
    { releasedAt: '2026-12-01T03:06:00', releaseSource: 'official', releaseStatus: 'RELEASED', reversedAt: undefined }
  );
  assert.match(e.releaseReversals[0].reversedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
  assert.equal(log().length, 3, 'no duplicate record');

  // Released and back a second time: both reversals are kept, oldest first.
  assert.equal((await run(rosterPage(people.slice(0, 2)))).code, 0);
  assert.equal(byCfn(gone.cfn).releaseSource, 'observed');
  assert.equal((await run(rosterPage(people))).code, 0);
  const twice = byCfn(gone.cfn).releaseReversals;
  assert.equal(twice.length, 2);
  assert.equal(twice[0].releaseSource, 'official');
  assert.equal(twice[1].releaseSource, 'observed');
});

test('bookings that never reappear have no releaseReversals field', async () => {
  const people = [1, 2].map(n => person(n));
  assert.equal((await run(rosterPage(people))).code, 0);
  assert.equal((await run(rosterPage(people.slice(0, 1)))).code, 0);
  assert.equal(byCfn(people[1].cfn).releaseReversals, undefined);
  assert.equal(byCfn(people[0].cfn).releaseReversals, undefined);
});

// ── Safety check, official-release matching ─────────────────────────────────

const many = (n, from = 1) => Array.from({ length: n }, (_, i) => person(from + i));

function runEnv(roster, releases, env) {
  fs.writeFileSync(path.join(dir, 'roster.html'), roster);
  fs.writeFileSync(path.join(dir, 'releases.html'), releases ?? releasesPage([]));
  return new Promise(resolve => {
    execFile(process.execPath, [path.join(ROOT, 'scrape.js')], {
      env: {
        ...process.env,
        DATA_DIR: path.join(dir, 'data'),
        ROSTER_HTML_FILE: path.join(dir, 'roster.html'),
        RELEASES_HTML_FILE: path.join(dir, 'releases.html'),
        SKIP_CHARGES: '1',
        ALLOW_LARGE_DROP: '',
        ...env
      }
    }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: stdout + stderr }));
  });
}

test('drop of more than 10% and more than 5 people: run fails, nobody released', async () => {
  assert.equal((await run(rosterPage(many(100)))).code, 0);
  const before = fs.readFileSync(path.join(dir, 'data', 'change_log.json'), 'utf8');
  const r = await run(rosterPage(many(89)));          // 11 gone = 11%
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /skipping diff to avoid false releases.*allow_large_drop/);
  assert.equal(fs.readFileSync(path.join(dir, 'data', 'change_log.json'), 'utf8'), before);
});

test('drop of exactly 10% is allowed', async () => {
  assert.equal((await run(rosterPage(many(100)))).code, 0);
  const r = await run(rosterPage(many(90)));          // 10 gone = 10%
  assert.equal(r.code, 0, r.out);
  assert.equal(log().filter(e => e.status === 'released').length, 10);
});

test('small population: losing 5 of 12 (42%) is allowed, losing 6 is not', async () => {
  assert.equal((await run(rosterPage(many(12)))).code, 0);
  assert.equal((await run(rosterPage(many(7)))).code, 0, '5 people never trips');
  // Start over with 12 and drop 6.
  fs.rmSync(path.join(dir, 'data'), { recursive: true });
  assert.equal((await run(rosterPage(many(12)))).code, 0);
  assert.equal((await run(rosterPage(many(6)))).code, 1);
});

test('ALLOW_LARGE_DROP=1 lets a large real drop through; empty roster still fails', async () => {
  assert.equal((await run(rosterPage(many(100)))).code, 0);
  const r = await runEnv(rosterPage(many(50)), null, { ALLOW_LARGE_DROP: '1' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /ALLOW_LARGE_DROP: accepting a drop of 50 \(100 -> 50\)/);
  assert.equal(log().filter(e => e.status === 'released').length, 50);
  const empty = await runEnv(rosterPage([]), null, { ALLOW_LARGE_DROP: '1' });
  assert.equal(empty.code, 1, 'an empty roster is never accepted');
});

test('release time that does not parse: labeled observed, not official', async () => {
  const people = many(3);
  assert.equal((await run(rosterPage(people))).code, 0);
  const rel = releasesPage([{ cfn: people[2].cfn, name: 'X', releasedAt: 'PENDING' }]);
  assert.equal((await run(rosterPage(people.slice(0, 2)), rel)).code, 0);
  const e = byCfn(people[2].cfn);
  assert.equal(e.releaseSource, 'observed');
  assert.match(e.releasedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/, 'observed time is our parsed scrape time');
  const blank = releasesPage([{ cfn: people[1].cfn, name: 'Y', releasedAt: '' }]);
  assert.equal((await run(rosterPage(people.slice(0, 1)), blank)).code, 0);
  assert.equal(byCfn(people[1].cfn).releaseSource, 'observed', 'blank release time is not official');
});

test('undated booking: an older release of the same person does not match', async () => {
  const people = [person(1), person(2), person(3, { bookDate: '' })];
  assert.equal((await run(rosterPage(people))).code, 0);
  const undated = byCfn(people[2].cfn);
  assert.equal(undated.bookedAt, null);
  // Recent Releases lists this person's earlier release (before we first saw them).
  const rel = releasesPage([{ cfn: people[2].cfn, name: 'X', releasedAt: '1/5/2020 3:00 PM' }]);
  assert.equal((await run(rosterPage(people.slice(0, 2)), rel)).code, 0);
  assert.equal(byCfn(people[2].cfn).releaseSource, 'observed');
});

// ── Undated bookings that leave and come back ───────────────────────────────
// A row with no book date is keyed <CFN>-seen<day first seen>. The parser's own
// id for it is "<CFN>-", so the old lookup never found the released record:
// the person came back as a second booking (same id if the same day).

const RETURN_WINDOW_NOTE = 'undated return';
const undatedPeople = () => [person(1), person(2), person(3, { bookDate: '' })];
const readStored = () => JSON.parse(fs.readFileSync(path.join(dir, 'data', 'change_log.json'), 'utf8'));
const writeStored = rows => fs.writeFileSync(path.join(dir, 'data', 'change_log.json'), JSON.stringify(rows, null, 2) + '\n');

test('undated booking released and listed again: same record, release kept in releaseReversals', async () => {
  const people = undatedPeople();
  assert.equal((await run(rosterPage(people))).code, 0);
  assert.equal((await run(rosterPage(people.slice(0, 2)))).code, 0);
  assert.equal(byCfn(people[2].cfn).status, 'released');
  const r = await run(rosterPage(people));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /REAPPEARED: LAST3, FIRST \(100003\)/);
  assert.equal(log().length, 3, RETURN_WINDOW_NOTE + ': no duplicate record');
  const e = byCfn(people[2].cfn);
  assert.equal(e.status, 'in_custody');
  assert.equal(e.releasedAt, null);
  assert.equal(e.releaseReversals.length, 1);
  assert.equal(e.releaseReversals[0].releaseSource, 'observed');
  assert.equal(new Set(log().map(x => x.id)).size, 3, 'ids are unique');
});

test('undated booking listed again after more than 24 hours: a new booking, not a reappearance', async () => {
  const people = undatedPeople();
  assert.equal((await run(rosterPage(people))).code, 0);
  assert.equal((await run(rosterPage(people.slice(0, 2)))).code, 0);
  const rows = readStored();
  const gone = rows.find(x => x.cfn === people[2].cfn);
  gone.releasedAt = '2026-01-01T10:00:00';           // long ago
  writeStored(rows);
  const r = await run(rosterPage(people));
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /REAPPEARED/);
  assert.equal(log().filter(x => x.cfn === people[2].cfn).length, 2);
  assert.equal(byCfn(people[2].cfn).releaseReversals, undefined);
});

test('a different undated person is never matched to someone else\'s release', async () => {
  const people = undatedPeople();
  assert.equal((await run(rosterPage(people))).code, 0);
  assert.equal((await run(rosterPage(people.slice(0, 2)))).code, 0);   // #3 released
  const stranger = person(9, { bookDate: '' });
  const r = await run(rosterPage([...people.slice(0, 2), stranger]));
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /REAPPEARED/);
  assert.equal(byCfn(people[2].cfn).status, 'released');
  assert.equal(byCfn(stranger.cfn).status, 'in_custody');
  assert.equal(log().length, 4);
});

test('dated booking that returns is unchanged: still found by its id', async () => {
  const people = [person(1), person(2), person(3)];
  assert.equal((await run(rosterPage(people))).code, 0);
  assert.equal((await run(rosterPage(people.slice(0, 2)))).code, 0);
  const r = await run(rosterPage(people));
  assert.match(r.out, /REAPPEARED/);
  assert.equal(log().length, 3);
});

test('two roster rows for one undated returning person count once', async () => {
  const people = undatedPeople();
  assert.equal((await run(rosterPage(people))).code, 0);
  assert.equal((await run(rosterPage(people.slice(0, 2)))).code, 0);
  assert.equal((await run(rosterPage([...people, people[2]]))).code, 0);
  assert.equal(log().length, 3);
});

// ── Repair of duplicates already in the data ────────────────────────────────

function dupPair(over = {}) {
  const base = { cfn: '100003', name: 'LAST3, FIRST', bookedAt: null, id: '100003-seen20261222', baseline: false };
  return [
    { ...base, status: 'in_custody', firstSeen: '2026-12-22T16:40:46', releasedAt: null, releaseSource: null, releaseStatus: null,
      charges: [{ description: 'NEW CHARGE' }], chargesCheckedAt: '2026-12-22T16:41:00', ...over.second },
    { ...base, status: 'released', firstSeen: '2026-12-22T14:55:24', releasedAt: '2026-12-22T15:55:24',
      releaseSource: 'observed', releaseStatus: null, charges: [], chargesCheckedAt: null, ...over.first }
  ];
}
const seedAndRun = async rows => {
  const people = [person(1), person(2), person(3, { bookDate: '' })];
  assert.equal((await run(rosterPage(people))).code, 0);
  writeStored([...rows, ...readStored().filter(x => x.cfn !== '100003')]);
  return people;
};

test('repair: a duplicated undated booking within 24h of the release is merged, then stable', async () => {
  const people = await seedAndRun(dupPair());
  const r = await run(rosterPage(people));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /REPAIRED/);
  const rows = log().filter(x => x.cfn === '100003');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].firstSeen, '2026-12-22T14:55:24', 'keeps the original first sighting');
  assert.equal(rows[0].status, 'in_custody');
  assert.equal(rows[0].releaseReversals.length, 1);
  assert.equal(rows[0].releaseReversals[0].releasedAt, '2026-12-22T15:55:24');
  assert.equal(rows[0].releaseReversals[0].reversedAt, '2026-12-22T16:40:46');
  assert.equal(rows[0].charges[0].description, 'NEW CHARGE', 'keeps the newer charges');
  const again = await run(rosterPage(people));
  assert.doesNotMatch(again.out, /REPAIRED/, 'second run changes nothing');
  assert.equal(log().filter(x => x.cfn === '100003').length, 1);
});

test('repair: a pair more than 24h apart, or two in-custody copies, is left alone', async () => {
  const far = await seedAndRun(dupPair({ second: { firstSeen: '2026-12-24T10:00:00' } }));
  assert.doesNotMatch((await run(rosterPage(far))).out, /REPAIRED/);
  assert.equal(log().filter(x => x.cfn === '100003').length, 2);
  fs.rmSync(path.join(dir, 'data'), { recursive: true });
  const both = await seedAndRun(dupPair({ first: { status: 'in_custody', releasedAt: null, releaseSource: null } }));
  assert.doesNotMatch((await run(rosterPage(both))).out, /REPAIRED/);
  assert.equal(log().filter(x => x.cfn === '100003').length, 2);
});

// ── Out-of-range release times: right shape, not a real time ─────────────────

test('release time that has the right shape but is out of range: labeled observed, not official', async () => {
  // toLocal() turns each of these into YYYY-MM-DDTHH:MM:SS, so a shape-only
  // check would accept them.
  for (const bad of ['12/9/2026 1:75 PM', '2/30/2026 9:30 AM', '13/9/2026 9:30 AM', '12/32/2026 9:30 AM']) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clark-test-'));
    const people = many(3);
    assert.equal((await run(rosterPage(people))).code, 0);
    const rel = releasesPage([{ cfn: people[2].cfn, name: 'X', releasedAt: bad }]);
    assert.equal((await run(rosterPage(people.slice(0, 2)), rel)).code, 0);
    const e = byCfn(people[2].cfn);
    assert.equal(e.releaseSource, 'observed', `${bad}: labeled ${e.releaseSource} with releasedAt ${e.releasedAt}`);
    assert.equal(e.releaseStatus, null, bad);
  }
});

test('a good release time is still official (control)', async () => {
  const people = many(3);
  assert.equal((await run(rosterPage(people))).code, 0);
  const rel = releasesPage([{ cfn: people[2].cfn, name: 'X', releasedAt: '12/9/2026 9:30 AM' }]);
  assert.equal((await run(rosterPage(people.slice(0, 2)), rel)).code, 0);
  const e = byCfn(people[2].cfn);
  assert.equal(e.releaseSource, 'official');
  assert.equal(e.releasedAt, '2026-12-09T09:30:00');
});

test('isLocalIso: only a real time in range passes', async () => {
  const { isLocalIso } = await import('../scrapers/clark.js');
  for (const ok of ['2026-12-09T09:30:00', '2026-12-31T23:59:59', '2028-02-29T00:00:00']) assert.equal(isLocalIso(ok), true, ok);
  for (const bad of [null, undefined, '', 'Pending', '2026-12-09', '2026-12-09T13:75:00', '2026-12-09T24:00:00',
    '2026-02-30T09:00:00', '2026-13-01T09:00:00', ' 2026-12-09T09:30:00']) assert.equal(isLocalIso(bad), false, String(bad));
});
