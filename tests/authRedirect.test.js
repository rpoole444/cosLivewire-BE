const assert = require('node:assert/strict');
const { sanitizeRedirectPath, googleLoginSuccessUrl, googleLoginErrorUrl } = require('../utils/authRedirect');

for (const input of [
  undefined, null, [], ['/events'], {}, '', 'https://evil.invalid', '//evil.invalid',
  '/\\evil.invalid', '/%5Cevil.invalid', '/%255cevil.invalid', '/%2Fevil.invalid',
  '/%252fevil.invalid', '/%09/evil.invalid', '/%2509/evil.invalid',
  '/\t/evil.invalid', '/events?bad=%0d%0a', '/events?bad=%2500',
  '/foo/..//evil.invalid', '/%2e%2e//evil.invalid',
]) {
  assert.equal(sanitizeRedirectPath(input), '/UserProfile', JSON.stringify(input));
}

const paths = [
  '/UserProfile', '/events?region=denver', '/eventRouter/example#claim',
  '/artist-signup?type=venue&source=event-claim&redirect=%2FeventRouter%2Fexample#claim',
  '/artist-signup?name=Annie%20%26%20Bob', '/artists/caf%C3%A9',
];
for (const input of paths) {
  assert.equal(sanitizeRedirectPath(input), input);
  const got = new URL(googleLoginSuccessUrl('https://app.alpinegrooveguide.com', input));
  const expected = new URL(input, 'https://app.alpinegrooveguide.com');
  assert.equal(got.origin, expected.origin);
  assert.equal(got.pathname, expected.pathname);
  assert.equal(got.hash, expected.hash);
  got.searchParams.delete('googleLogin');
  assert.deepEqual([...got.searchParams], [...expected.searchParams]);
}
const success = new URL(googleLoginSuccessUrl('https://app.alpinegrooveguide.com', '/eventRouter/example?googleLogin=old#claim'));
assert.equal(success.searchParams.get('googleLogin'), 'success');
assert.equal(success.hash, '#claim');
const err = new URL(googleLoginErrorUrl('https://app.alpinegrooveguide.com', '/eventRouter/example#claim', 'Try again'));
assert.equal(err.pathname, '/LoginPage');
assert.equal(err.searchParams.get('googleLogin'), 'error');
assert.equal(err.searchParams.get('message'), 'Try again');
assert.equal(err.searchParams.get('redirect'), '/eventRouter/example#claim');
assert.equal(new URL(googleLoginErrorUrl('https://app.alpinegrooveguide.com', '//evil.invalid', 'error')).searchParams.get('redirect'), '/UserProfile');
console.log('OAuth redirect validation, nested query, error return path and fragment tests passed.');
