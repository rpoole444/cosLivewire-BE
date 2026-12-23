const FALLBACK_REDIRECT = '/UserProfile';
const CONTROL_OR_BACKSLASH = /[\u0000-\u001f\u007f\\]/;

// Decode nested percent escapes for inspection, not for navigation. A nested
// redirect in query parameters can legitimately contain encoded path separators;
// path segments themselves may not hide a slash or backslash.
const decodeForInspection = (value, rejectEncodedSlash = false) => {
  let current = value;
  for (let i = 0; i < 8; i += 1) {
    if (CONTROL_OR_BACKSLASH.test(current)) return null;
    if (rejectEncodedSlash && /%2f/i.test(current)) return null;
    if (!/%[a-f0-9]{2}/i.test(current)) return current;
    try {
      const decoded = decodeURIComponent(current);
      if (decoded === current) return current;
      current = decoded;
    } catch {
      // Malformed/partial escapes can parse inconsistently across redirect clients.
      return null;
    }
  }
  return null;
};

const sanitizeRedirectPath = (value) => {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) {
    return FALLBACK_REDIRECT;
  }
  const path = value.split(/[?#]/, 1)[0];
  const safePath = decodeForInspection(path, true);
  if (!safePath || !safePath.startsWith('/') || safePath.startsWith('//') ||
      decodeForInspection(value) === null) return FALLBACK_REDIRECT;
  try {
    // WHATWG URL parsing normalizes dot segments; reject paths that normalize
    // to network-path style even if the input appeared to have one leading slash.
    const parsed = new URL(value, 'https://agg.invalid');
    if (parsed.origin !== 'https://agg.invalid' || parsed.pathname.startsWith('//')) {
      return FALLBACK_REDIRECT;
    }
  } catch {
    return FALLBACK_REDIRECT;
  }
  return value;
};

const googleLoginSuccessUrl = (frontendBase, value) => {
  const url = new URL(sanitizeRedirectPath(value), frontendBase);
  url.searchParams.set('googleLogin', 'success');
  return url.toString();
};

const googleLoginErrorUrl = (frontendBase, value, message) => {
  const url = new URL('/LoginPage', frontendBase);
  url.searchParams.set('googleLogin', 'error');
  url.searchParams.set('message', String(message));
  url.searchParams.set('redirect', sanitizeRedirectPath(value));
  return url.toString();
};

module.exports = { sanitizeRedirectPath, googleLoginSuccessUrl, googleLoginErrorUrl };
