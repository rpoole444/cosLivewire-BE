const { createHash, timingSafeEqual } = require('node:crypto');
const dayjs = require('dayjs');
const utc = require('dayjs/plugin/utc');
const timezone = require('dayjs/plugin/timezone');
const customParseFormat = require('dayjs/plugin/customParseFormat');

dayjs.extend(utc);
dayjs.extend(timezone);
dayjs.extend(customParseFormat);

const ZONE = 'America/Denver';
const FORMAT = 'YYYY-MM-DD';
const MAX_TEXT_LENGTH = 200000;
const hash = (value) => createHash('sha256').update(value).digest();

const checkIntakeToken = (auth, expected) => {
  if (typeof expected !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(expected) ||
      typeof auth !== 'string' || !/^Bearer [A-Za-z0-9_-]{32,128}$/.test(auth)) return false;
  return timingSafeEqual(hash(auth.slice(7)), hash(expected));
};

function readIntake(body, now = new Date()) {
  const today = dayjs(now).tz(ZONE).format(FORMAT);
  const current = dayjs(today, FORMAT, true);
  const fail = (message) => ({ error: message });
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('Object payload required');
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(body.message_id || '') || typeof body.message_id !== 'string') {
    return fail('A stable connector message_id is required');
  }
  if (typeof body.issue_date !== 'string') return fail('A valid issue_date in Denver is required');
  const date = dayjs(body.issue_date, FORMAT, true);
  if (!date.isValid() || date.isAfter(current) || date.isBefore(current.subtract(7, 'day'))) {
    return fail('issue_date must be within the last seven Denver calendar days');
  }
  if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > MAX_TEXT_LENGTH) {
    return fail('Plain text is required (maximum 200,000 characters)');
  }
  const mode = body.mode === undefined ? 'preview' : body.mode;
  if (!['preview', 'stage', 'publish_clean'].includes(mode)) return fail('Mode must be preview, stage, or publish_clean');
  if (body.is_correction !== undefined && typeof body.is_correction !== 'boolean') return fail('is_correction must be boolean');
  const sourceUrl = typeof body.source_url === 'string' ? body.source_url : null;
  if (sourceUrl !== null) {
    try {
      const url = new URL(sourceUrl);
      if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash || sourceUrl.length > 500 ||
          !['mailchi.mp', 'moondogmusicshop.com', 'www.moondogmusicshop.com'].includes(url.hostname)) {
        return fail('Source URL must be a public Moondog newsletter or website');
      }
    } catch {
      return fail('Invalid source URL');
    }
  }

  return {
    today,
    endDate: date.add(14, 'day').format(FORMAT),
    issueDate: body.issue_date,
    messageId: body.message_id,
    text: body.text,
    isCorrection: body.is_correction === true,
    sourceUrl,
    mode,
  };
}

module.exports = { checkIntakeToken, readIntake };
