const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname, '../scripts/moondog-gmail/Code.gs'), 'utf8');
const endpoint = 'https://api.alpinegrooveguide.com/api/imports/automation/moondog/stage';
const text = '** Thursday, Nov 26\nDazzle, Some Artist, 6 p.m.';
const sender = 'Moondog Music Shop <moondogmusiccos@169910457.mailchimpapp.com>';
const auth = 'mx.google.com; dkim=pass header.i=@mailchimpapp.com; dmarc=pass (p=REJECT) header.from=mailchimpapp.com';
const edition = (id, subject, time, overrides = {}) => {
  const headers = [
    { name: 'From', value: overrides.sender ?? sender },
    { name: 'Subject', value: subject },
    { name: 'Authentication-Results', value: overrides.auth ?? auth },
  ];
  return {
    id, internalDate: String(Date.parse(time)),
    payload: { mimeType: 'multipart/alternative', headers,
      parts: [{ mimeType: 'text/plain', body: { size: text.length, data: Buffer.from((overrides.intro ?? 'Newsletter intro with https://example.com/private') + '\n' + text + '\nUnsubscribe from this list\nfooter').toString('base64url') } }],
    },
  };
};
const original = edition('moondog-001', "11/26/26 Moondog Music's Tunes Around Town", '2026-11-27T23:03:08Z');
const correction = edition('moondog-002', "11/26/26- Correction- Moondog Music's Tunes Around Town", '2026-11-28T23:03:08Z');
const fake = edition('moondog-evil', "11/27/26 Moondog Music's Tunes Around Town", '2026-11-29T23:03:08Z', { auth: 'mx.google.com; dmarc=fail header.from=mailchimpapp.com' });
const other = edition('mom-00000', "11/27/26 Moondog Music's Tunes Around Town", '2026-11-29T23:03:08Z', { sender: 'Someone Else <other@gmail.com>' });
const tooLate = edition('date-00000', "11/31/26 Moondog Music's Tunes Around Town", '2026-12-01T23:03:08Z');

const messages = [original, fake, other, tooLate];
const posts = [];
const logs = [];
const reads = [];
const properties = {
  MOONDOG_INTAKE_URL: endpoint,
  MOONDOG_INTAKE_TOKEN: 'someverylong_token_for_unit_testing_123',
};
let response = 201;
let releases = 0;
let gotLock = true;
const sandbox = vm.createContext({
  Date: class extends Date {
    constructor(...args) { super(...(args.length ? args : ['2026-12-01T12:00:00Z'])); }
    static now() { return Date.parse('2026-12-01T12:00:00Z'); }
  },
  console: { log: msg => logs.push(msg) },
  PropertiesService: { getScriptProperties: () => ({
    getProperty: key => properties[key], getKeys: () => Object.keys(properties),
    deleteProperty: key => { delete properties[key]; },
    setProperty: (key, value) => { properties[key] = value; },
  }) },
  Gmail: { Users: { Messages: {
    list: (_me, options) => {
      assert.match(options.q, /from:moondogmusiccos@169910457\.mailchimpapp\.com/);
      return { messages: messages.map(({id}) => ({id})) };
    },
    get: (_me, id, options) => {
      reads.push({ id, format: options.format });
      const result = messages.find(item => item.id === id);
      return options.format === 'full' ? result : {
        id: result.id, internalDate: result.internalDate, payload: { headers: result.payload.headers },
      };
    },
  } } },
  LockService: { getScriptLock: () => ({
    tryLock: () => gotLock,
    releaseLock: () => releases++,
  }) },
  Utilities: {
    formatDate: date => date.toISOString().slice(0, 10),
    base64DecodeWebSafe: data => Buffer.from(data, 'base64url'),
    newBlob: data => ({ getDataAsString: () => data.toString('utf8') }),
  },
  UrlFetchApp: { fetch: (url, options) => {
    posts.push({url, options, body: JSON.parse(options.payload)});
    return { getResponseCode: () => response };
  } },
});

vm.runInContext(script, sandbox);
sandbox.previewMoondogInbox();
assert.deepEqual(JSON.parse(logs[0]), [{ issueDate: '2026-11-26', isCorrection: false }]);
assert.equal(posts.length, 0);
assert.equal(reads.some(x => x.format === 'full'), false);
assert.equal(properties.MOONDOG_EDITION_2026, undefined);
sandbox.stageMoondogInbox();
assert.equal(posts.length, 1);
assert.equal(posts[0].url, endpoint);
assert.equal(posts[0].options.followRedirects, false);
assert.equal(posts[0].options.headers.Authorization, 'Bearer ' + properties.MOONDOG_INTAKE_TOKEN);
assert.deepEqual(posts[0].body, {
  text, issue_date: '2026-11-26', message_id: original.id, is_correction: false, mode: 'stage',
});
sandbox.stageMoondogInbox();
assert.equal(posts.length, 1, 'replaying the same message does not submit twice');
messages.push(correction);
response = 503;
assert.throws(() => sandbox.stageMoondogInbox(), /503/);
response = 200;
sandbox.stageMoondogInbox();
assert.equal(posts.length, 3);
assert.equal(posts[2].body.message_id, correction.id);
assert.equal(posts[2].body.is_correction, true);
assert.equal(posts[2].body.issue_date, '2026-11-26');
assert.equal(releases, 4);
gotLock = false;
sandbox.stageMoondogInbox();
assert.equal(posts.length, 3);
gotLock = true;
properties.MOONDOG_INTAKE_MODE = 'publish_clean';
const stronger = edition('moondog-strong', "11'27/26 Moondog Music's Tunes Around Town", '2026-11-30T23:03:08Z', {
  auth: auth + '; spf=pass smtp.mailfrom=bounce-mc.us14_169910457.10361963-342e023922@mail158.sea81.mcsv.net',
});
const weaker = edition('moondog-weak', "11’28/26 Moondog Music's Tunes Around Town", '2026-11-30T23:10:08Z');
messages.push(stronger, weaker);
sandbox.stageMoondogInbox();
assert.deepEqual(posts.slice(3).map((post) => post.body.mode), ['publish_clean', 'stage']);
properties.MOONDOG_INTAKE_URL = 'https://unrelated.example/api/imports/automation/moondog/stage';
assert.throws(() => sandbox.stageMoondogInbox(), /private script properties/);
assert.equal(posts.length, 5);
assert.deepEqual(posts.slice(3).map((post) => post.body.issue_date), ['2026-11-27', '2026-11-28']);
assert.equal(sandbox.moondogTrustedEdition_(
  edition('moondog-dec-003', "12'3/26 Moondog Music's Tunes Around Town", '2026-12-03T18:00:00Z'),
)?.issueDate, '2026-12-03');
for (const dateStamp of ["12'3'26", "12’3’26", '12.3/26', "2'30/26", "13’3/26"]) {
  assert.equal(sandbox.moondogTrustedEdition_(
    edition('moondog-invalid', dateStamp + " Moondog Music's Tunes Around Town", '2026-12-03T18:00:00Z'),
  ), null, dateStamp);
}
properties.MOONDOG_INTAKE_URL = endpoint;
messages.push(edition('moondog-editorial', "11/29/26 Moondog Music's Tunes Around Town", '2026-11-30T23:18:00Z', {
  auth: auth + '; spf=pass smtp.mailfrom=bounce-mc.us14_169910457.10361963-342e023922@mail158.sea81.mcsv.net',
  intro: 'Private intro https://example.com/private\nPS: This week’s fake\nlisting was inspired by a football game.',
}));
sandbox.stageMoondogInbox();
assert.deepEqual(posts[5].body, {
  text: '[Moondog edition contains a publisher editorial warning]\n' + text,
  issue_date: '2026-11-29', message_id: 'moondog-editorial', is_correction: false, mode: 'stage',
});
console.log('Moondog Gmail bridge tests passed');
