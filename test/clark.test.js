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
