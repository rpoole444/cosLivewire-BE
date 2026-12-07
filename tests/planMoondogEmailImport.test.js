const { test } = require('node:test');
const assert = require('node:assert/strict');
const { planMoondogEmailImport: plan } = require('../utils/planMoondogEmailImport');
const { checkIntakeToken, readIntake } = require('../utils/moondogAutomationIntake');

const fixture = [
  '** Tunes Around Town Live Music Listings',
  'Intro paragraph, no listings',
  '** Thursday, Nov 26',
  'Buffalo Lodge, Past Jam, 7 p.m.',
  '** Wednesday, Dec 2',
  'Black Sheep, Band A, Band B, 7 p.m.',
  'Buffalo Lodge, Black Rose Acoustic Society Open Mic, 6 p.m.',
  'Buffalo Lodge, Black Rose Acoustic Society Open Mic, 6 p.m.',
  'Jack Quinn’s, TBA, 6:30 p.m.',
  'New Venue, Another Act, 12 noon',
  '*Jack Quinn’s, Special Holiday Band, 5:30 p.m.',
  'Black Sheep, Matinee, 12 noon',
  'Black Sheep, Two Sets, 2 p.m., 7 p.m.',
  'Moondog Music Shop',
  'Black Sheep, Footer Escape, 11 p.m.',
].join('\r\n');
const base = {
  text: fixture,
  issueDate: '2026-11-26',
  today: '2026-12-01',
  knownVenues: [
    { id: 37, display_name: 'The Black Sheep', aliases: ['Black Sheep'] },
    { id: 5, display_name: 'Buffalo Lodge' },
    { id: 8, display_name: "Jack Quinn's" },
  ],
};

test('reads Mailchimp headings, excludes stale dates and footer, and holds questionable records', () => {
  const result = plan(base);
  assert.deepEqual(result.eligible.map((e) => [e.artist_display, e.start_time, e.venue_profile_id]), [
    ['Black Rose Acoustic Society Open Mic', '18:00:00', 5],
    ['Matinee', '12:00:00', 37],
  ]);
  assert.equal(result.review.find((e) => e.artist_display === 'Another Act').reason, 'unverified_venue');
  for (const artist of ['TBA', 'Special Holiday Band', 'Band A, Band B', 'Two Sets']) {
    assert.equal(result.review.find((e) => e.artist_display === artist).reason, 'parser_warning');
  }
  assert.equal(result.review.some((e) => /Past Jam|Footer Escape/.test(e.raw_block)), false);
});

test('same event on a replay is unchanged; only a unique Moondog-origin match is a correction candidate', () => {
  const existing = {
    date: '2026-12-02',
    venue_profile_id: 5,
    start_time: '17:00:00',
    source: 'moondog',
    title: 'Black Rose Acoustic Society Open Mic',
    id: 10,
  };
  const correction = plan({ ...base, existingEvents: [existing], isCorrection: true });
  assert.deepEqual(correction.correctionCandidates.map((e) => [e.existing_event_id, e.old_start_time, e.start_time]), [
    [10, '17:00:00', '18:00:00'],
  ]);
  const staged = plan({ ...base, existingEvents: [{ ...existing, is_staged: true, batch_id: 8 }], isCorrection: true });
  assert.equal(staged.correctionCandidates[0].existing_event_id, undefined);
  assert.equal(staged.correctionCandidates[0].existing_import_event_id, 10);
  assert.equal(staged.correctionCandidates[0].existing_batch_id, 8);
  const otherSource = plan({ ...base, existingEvents: [{ ...existing, source: 'profile' }], isCorrection: true });
  assert.equal(otherSource.correctionCandidates.length, 0);
  assert.ok(otherSource.review.some((e) => e.reason === 'conflicting_existing_listing'));
  const duplicate = plan({ ...base, existingEvents: [{ ...existing, start_time: '18:00:00' }] });
  assert.equal(duplicate.unchanged.length, 1);
});

test('spans New Year correctly and rejects unsafe broad dates', () => {
  const text = '** Friday, Jan 1\nBuffalo Lodge, Jam, 6 p.m.';
  const result = plan({ ...base, issueDate: '2026-12-31', today: '2026-12-31', text });
  assert.equal(result.eligible[0].date, '2027-01-01');
  assert.throws(() => plan({ ...base, text: text.replace('Friday', 'Saturday') }), /No dated schedule/);
  assert.throws(() => plan({ ...base, text: 'Alpine Groove Guide email without events' }), /No dated schedule/);
});

test('intake requires its own bearer token, selects preview by default and uses Denver date', () => {
  const token = 'A'.repeat(32);
  assert.equal(checkIntakeToken('Bearer ' + token, token), true);
  assert.equal(checkIntakeToken('Bearer ' + token.slice(1) + 'B', token), false);
  assert.equal(checkIntakeToken('Bearer A', 'A'), false);
  const now = new Date('2026-12-02T04:00:00Z'); // Still December 1 in Denver.
  const input = { message_id: 'gmail:1234', issue_date: '2026-11-26', text: fixture };
  assert.equal(readIntake(input, now).today, '2026-12-01');
  assert.equal(readIntake(input, now).mode, 'preview');
  assert.match(readIntake({ ...input, issue_date: '2026-12-02' }, now).error, /last seven/);
  assert.match(readIntake({ ...input, mode: 'publish' }, now).error, /Mode/);
  assert.match(readIntake({ ...input, source_url: 'https://other.example' }, now).error, /public Moondog/);
});

test('holds all listings on an asterisk-confirmation date, before and after its legend only', () => {
  const result = plan({
    ...base,
    text: [
      '** Tuesday, Dec 1',
      'Buffalo Lodge, Early Unmarked Show, 6 p.m.',
      '*Buffalo Lodge, Marked Show, 8 p.m.',
      '* Definitely happening',
      'Open Mics & Jams',
      'Buffalo Lodge, Late Unmarked Show, 9 p.m.',
      '** Wednesday, Dec 2',
      'Buffalo Lodge, Following Date, 6 p.m.',
    ].join('\n'),
  });
  assert.deepEqual(result.eligible.map((event) => event.artist_display), ['Following Date']);
  assert.equal(result.review.length, 3);
  assert.ok(result.review.every((event) => event.parse_warnings.includes('date_confirmation_legend')));
});

test('exact clock-time corrections survive matching rounded fingerprints', () => {
  const text = '** Wednesday, Dec 2\nBuffalo Lodge, Reserved Show, 7:05 p.m.';
  const original = plan({ ...base, text: text.replace('7:05 p.m.', '7 p.m.') }).eligible[0];
  const incoming = plan({ ...base, text }).eligible[0];
  assert.equal(original.fingerprint, incoming.fingerprint);
  const existingEvents = [{ ...original, id: 10, source: 'moondog', source_fingerprint: original.fingerprint }];
  const corrected = plan({ ...base, text, existingEvents, isCorrection: true });
  assert.equal(corrected.unchanged.length, 0);
  assert.deepEqual(corrected.correctionCandidates.map((event) => [
    event.existing_event_id, event.old_start_time, event.start_time,
  ]), [[10, '19:00:00', '19:05:00']]);
  assert.equal(plan({ ...base, text, existingEvents }).review[0].reason, 'conflicting_existing_listing');
});

test('holds every distinct title sharing a verified venue and clock slot, regardless of order', () => {
  const conflicting = [
    'Black Sheep, First Show Name, 7 p.m.',
    'The Black Sheep, Alternate Show Name, 7 p.m.',
  ];
  for (const lines of [conflicting, [...conflicting].reverse()]) {
    const result = plan({
      ...base,
      text: [
        '** Tuesday, Dec 1',
        ...lines, lines[0],
        'Black Sheep, Separately Scheduled Set, 8 p.m.',
        'Buffalo Lodge, Other Venue Show, 7 p.m.',
        '** Wednesday, Dec 2',
        'Black Sheep, Next Date Show, 7 p.m.',
      ].join('\n'),
    });
    assert.deepEqual(result.review.map((event) => event.artist_display).sort(), [
      'Alternate Show Name', 'First Show Name',
    ]);
    assert.ok(result.review.every((event) => event.reason === 'conflicting_titles_at_slot'));
    assert.deepEqual(result.eligible.map((event) => event.artist_display), [
      'Separately Scheduled Set', 'Other Venue Show', 'Next Date Show',
    ]);
  }
});

test('holds every date after an intro editorial warning, and punctuation-only billing without a warning', () => {
  const listings = ['** Tuesday, Dec 1', 'Black Sheep, ???, 7 p.m.',
    '** Wednesday, Dec 2', 'Buffalo Lodge, Ordinary Show, 8 p.m.'].join('\n');
  for (const intro of ['PS: This week’s fake\nlisting was inspired by a football game.',
    '[Moondog edition contains a publisher editorial warning]']) {
    const held = plan({ ...base, text: intro + '\n' + listings });
    assert.equal(held.eligible.length, 0);
    assert.equal(held.review.length, 2);
    assert.ok(held.review.every((e) => e.parse_warnings.includes('edition_editorial_warning')));
  }
  const normal = plan({ ...base, text: listings });
  assert.deepEqual(normal.eligible.map((e) => e.artist_display), ['Ordinary Show']);
  assert.deepEqual(normal.review.map((e) => e.parse_warnings), [['artist_missing']]);
});
