const MOONDOG_SENDER = 'moondogmusiccos@169910457.mailchimpapp.com';
const MOONDOG_QUERY = 'from:' + MOONDOG_SENDER + ' subject:"Tunes Around Town" newer_than:9d -in:spam -in:trash';
const MOONDOG_STATE_PREFIX = 'MOONDOG_EDITION_';
const MOONDOG_MAX_TEXT = 80000;
const MOONDOG_EDITORIAL_HOLD = '[Moondog edition contains a publisher editorial warning]';
const MOONDOG_EDITORIAL_WARNING = /\b(?:fake|fictional|planted|joke|made[- ]up)\s+(?:show|event|listing)s?\b/i;

function moondogMessageHeader_(payload, name) {
  return (payload.headers || []).find(item => String(item.name).toLowerCase() === name.toLowerCase())?.value || '';
}

function moondogTrustedEdition_(message) {
  const payload = message.payload || {};
  const from = moondogMessageHeader_(payload, 'From').trim();
  const sender = (from.match(/<([^<>]+)>$/)?.[1] || from).trim().toLowerCase();
  if (sender !== MOONDOG_SENDER) return null;
  const auth = (payload.headers || []).find(item => String(item.name).toLowerCase() === 'authentication-results'
    && /^mx\.google\.com\s*;/i.test(String(item.value)))?.value || '';
  if (!/\bdmarc=pass\b[^;]*\bheader\.from=mailchimpapp\.com\b/i.test(auth)) return null;
  const subject = moondogMessageHeader_(payload, 'Subject').trim();
  if (!/Moondog Music['’]s Tunes Around Town\s*$/i.test(subject)) return null;
  // Some editions use an apostrophe for the first date separator only.
  const stamp = subject.match(/^(\d{1,2})[/'’](\d{1,2})\/(\d{4}|\d{2})(?=[\s-])/);
  if (!stamp) return null;
  const year = Number(stamp[3]) + (stamp[3].length === 2 ? 2000 : 0);
  const iso = [year, stamp[1].padStart(2, '0'), stamp[2].padStart(2, '0')].join('-');
  const date = new Date(iso + 'T00:00:00Z');
  const receivedMs = Number(message.internalDate);
  if (!Number.isFinite(+date) || date.toISOString().slice(0, 10) !== iso
    || !Number.isSafeInteger(receivedMs) || receivedMs <= 0
    || !/^[a-z\d_-]{8,128}$/i.test(message.id || '')) return null;
  // Direct Mailchimp deliveries observed in this mailbox authenticate the specific
  // tenant in the SPF envelope sender, in addition to DMARC and aligned DKIM.
  const publishingSenderVerified = /\bdkim=pass\b[^;]*\bheader\.i=@mailchimpapp\.com\b/i.test(auth)
    && /\bspf=pass\b[^;]*\bsmtp\.mailfrom=bounce-mc\.us14_169910457\.[a-z0-9-]+@[a-z0-9.-]+\.(?:mcsv|rsgsv)\.net\b/i.test(auth);
  return { issueDate: iso, messageId: message.id, receivedMs, publishingSenderVerified,
    isCorrection: /\b(?:update(?:d)?|correct(?:ed|ion)|revised)\b/i.test(subject) };
}

function moondogPlainText_(part, messageId) {
  if (part.mimeType === 'text/plain' && !part.filename) {
    if (Number(part.body?.size) > MOONDOG_MAX_TEXT) return '';
    const data = part.body?.data || (part.body?.attachmentId
      ? Gmail.Users.Messages.Attachments.get('me', messageId, part.body.attachmentId).data : '');
    if (!data || data.length > MOONDOG_MAX_TEXT * 2) return '';
    return Utilities.newBlob(Utilities.base64DecodeWebSafe(data)).getDataAsString('UTF-8');
  }
  if (part.mimeType === 'message/rfc822' || part.filename) return '';
  for (const child of part.parts || []) {
    const found = moondogPlainText_(child, messageId);
    if (found) return found;
  }
  return '';
}

function moondogListingsOnly_(body) {
  const lines = body.split(/\r?\n/);
  const first = lines.findIndex(line =>
    /^\s*(?:\*\*\s*)?(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),\s*[A-Z][a-z]+\s+\d{1,2}\b/i.test(line)
  );
  if (first < 0) return '';
  const rest = lines.slice(first);
  const end = rest.findIndex(line => /^\s*(?:={5,}|unsubscribe from this list|update subscription preferences)\s*/i.test(line));
  // Preserve the warning as a marker, not subscriber-only intro text.
  const needsReview = MOONDOG_EDITORIAL_WARNING.test(lines.slice(0, first).join(' '));
  return (needsReview ? MOONDOG_EDITORIAL_HOLD + '\n' : '')
    + (end < 0 ? rest : rest.slice(0, end)).join('\n')
    .replace(/https?:\/\/[^\s)>]+/gi, '[link omitted]').trim();
}

function moondogCandidates_(properties) {
  const result = Gmail.Users.Messages.list('me', { q: MOONDOG_QUERY, maxResults: 20 });
  if (result.nextPageToken) throw new Error('Too many matching messages; review the Moondog inbox filter.');
  const newestByEdition = {};
  const today = Utilities.formatDate(new Date(), 'America/Denver', 'yyyy-MM-dd');
  const cutoff = new Date(Date.parse(today + 'T00:00:00Z') - 7 * 86400000).toISOString().slice(0, 10);
  for (const { id } of result.messages || []) {
    const message = Gmail.Users.Messages.get('me', id, {
      format: 'metadata',
      metadataHeaders: ['From', 'Subject', 'Authentication-Results'],
    });
    const edition = moondogTrustedEdition_(message);
    if (!edition || edition.issueDate < cutoff || edition.issueDate > today) continue;
    if (!newestByEdition[edition.issueDate] || newestByEdition[edition.issueDate].receivedMs < edition.receivedMs) {
      newestByEdition[edition.issueDate] = edition;
    }
  }
  return Object.values(newestByEdition)
    .filter(edition => edition.receivedMs > Number(properties.getProperty(MOONDOG_STATE_PREFIX + edition.issueDate) || 0))
    .sort((a, b) => a.receivedMs - b.receivedMs);
}

// Preview reads metadata only, never sends mail content, and does not mark anything as processed.
function previewMoondogInbox() {
  const candidates = moondogCandidates_(PropertiesService.getScriptProperties());
  console.log(JSON.stringify(candidates.map(({issueDate, isCorrection}) => ({issueDate, isCorrection}))));
}

// Run on a private, owner-installed time trigger after the backend staging endpoint is configured.
function stageMoondogInbox() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    const properties = PropertiesService.getScriptProperties();
    const token = properties.getProperty('MOONDOG_INTAKE_TOKEN') || '';
    const endpoint = properties.getProperty('MOONDOG_INTAKE_URL') || '';
    const mode = properties.getProperty('MOONDOG_INTAKE_MODE') || 'stage';
    if (!['stage', 'publish_clean'].includes(mode)) throw new Error('Unknown Moondog intake mode.');
    if (!/^https:\/\/api\.alpinegrooveguide\.com\/api\/imports\/automation\/moondog\/stage$/.test(endpoint) || !/^[A-Za-z0-9_-]{32,128}$/.test(token)) {
      throw new Error('Set the scoped intake URL and token in the private script properties.');
    }
    // Old edition keys are outside the Gmail query window and can be removed.
    const oldest = new Date(Date.now() - 21 * 86400000).toISOString().slice(0, 10);
    for (const key of properties.getKeys()) {
      if (key.startsWith(MOONDOG_STATE_PREFIX) && key.slice(MOONDOG_STATE_PREFIX.length) < oldest) properties.deleteProperty(key);
    }
    const candidates = moondogCandidates_(properties);
    for (const candidate of candidates) {
      const message = Gmail.Users.Messages.get('me', candidate.messageId, { format: 'full' });
      const rechecked = moondogTrustedEdition_(message);
      if (!rechecked || rechecked.receivedMs !== candidate.receivedMs || rechecked.issueDate !== candidate.issueDate) {
        throw new Error('Matching Gmail message could not be reverified.');
      }
      const text = moondogListingsOnly_(moondogPlainText_(message.payload, candidate.messageId));
      if (!text.trim() || text.length > MOONDOG_MAX_TEXT) throw new Error('Missing or oversized plain-text Moondog edition.');
      const response = UrlFetchApp.fetch(endpoint, {
        method: 'post', contentType: 'application/json',
        headers: { Authorization: 'Bearer ' + token },
        payload: JSON.stringify({
          text, issue_date: candidate.issueDate, message_id: candidate.messageId,
          is_correction: candidate.isCorrection,
          mode: mode === 'publish_clean' && rechecked.publishingSenderVerified && !candidate.isCorrection
            && !text.startsWith(MOONDOG_EDITORIAL_HOLD + '\n')
            ? 'publish_clean' : 'stage',
        }),
        followRedirects: false,
        muteHttpExceptions: true,
      });
      const status = response.getResponseCode();
      if (status < 200 || status >= 300) throw new Error('Moondog staging endpoint returned HTTP ' + status + '.');
      properties.setProperty(MOONDOG_STATE_PREFIX + candidate.issueDate, String(candidate.receivedMs));
      console.log('Intake accepted for Moondog edition ' + candidate.issueDate + '.');
    }
  } finally {
    lock.releaseLock();
  }
}
