const { parseVenueLine } = require('./parseMoondogCalendar');
const dayjs = require('dayjs');
const customParseFormat = require('dayjs/plugin/customParseFormat');

dayjs.extend(customParseFormat);

const DATE_FORMAT = 'YYYY-MM-DD';
const DAY = /^(?:\*{1,2}\s+)?(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),\s+([A-Za-z]+)\s+(\d{1,2})(?:\s+\*{1,2})?$/i;
const TIME = /(?<![\d:])(?:1[0-2]|[1-9])(?::[0-5]\d)?\s*[ap]\.?m\.?(?![\w:])/gi;
const NOON = /(?:12\s+)?noon\b/gi;
const END = /^(?:Moondog Music Shop|Want to change how you receive these emails\?)$/i;
const PROMO = /^(?:\*?\s*(?:Rocky Mountain Highway|Please |Thanks|Subscribe|Shameless|If |You can |We have |We just |Venmo:|Paypal:|At Moondog\b))/i;
const CONFIRMATION_LEGEND = /^\*{1,2}\s*definitely happening[.!]?(?:\s*\*{1,2})?$/i;
const UNKNOWN = /^(?:(?:tba|tbd|n\/a|unknown)\.?|[?\s]+)$/i;
const EDITORIAL_WARNING = /\[Moondog edition contains a publisher editorial warning\]|\b(?:fake|fictional|planted|joke|made[- ]up)\s+(?:show|event|listing)s?\b/i;
const normalize = (text) => String(text || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
  .replace(/[’']/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const timeKey = (value) => {
  const match = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(String(value || ''));
  return match ? `${match[1]}:${match[2]}:${match[3] || '00'}` : '';
};

function findDate(header, issueDate) {
  const [, weekday, month, day] = header;
  const year = issueDate.year();
  const upperMonth = month.slice(0, 1).toUpperCase() + month.slice(1).toLowerCase();
  for (const candidateYear of [year, year - 1, year + 1]) {
    const candidate = dayjs(`${upperMonth} ${Number(day)} ${candidateYear}`, ['MMM D YYYY', 'MMMM D YYYY'], true);
    if (!candidate.isValid() || candidate.format('dddd').toLowerCase() !== weekday.toLowerCase()) continue;
    const delta = candidate.diff(issueDate, 'day');
    if (delta >= -7 && delta <= 14) return candidate;
  }
  return null;
}

function extractEmailEvents(text, issueDate) {
  const reference = dayjs(issueDate, DATE_FORMAT, true);
  if (!reference.isValid()) throw new Error('A valid issueDate (YYYY-MM-DD, Denver local) is required');
  if (typeof text !== 'string' || text.length > 200000) throw new Error('Expected plain text, up to 200,000 characters');
  const candidates = [];
  const reviewLines = [];
  const confirmationLegendDates = new Set();
  let date;
  let headingCount = 0;
  const lines = text.split(/\r?\n/);
  const firstHeading = lines.findIndex((line) => DAY.test(line.trim()));
  const editorialHold = firstHeading > 0 && EDITORIAL_WARNING.test(lines.slice(0, firstHeading).join(' '));
  for (const raw of lines) {
    const line = raw.trim();
    const header = DAY.exec(line);
    if (header) {
      date = findDate(header, reference);
      if (date) headingCount += 1;
      else reviewLines.push({ line, reason: 'invalid_or_out_of_window_heading' });
      continue;
    }
    if (!date) continue;
    if (END.test(line)) break;
    if (CONFIRMATION_LEGEND.test(line)) {
      confirmationLegendDates.add(date.format(DATE_FORMAT));
      continue;
    }
    if (!line || PROMO.test(line) || /^Open Mics?\b/i.test(line)) continue;
    const isMarked = /^\*/.test(line);
    const cleaned = line.replace(/^[-*]\s*/, '').replace(NOON, '12 p.m.');
    const starts = [...cleaned.matchAll(TIME)];
    if (!starts.length || !cleaned.includes(',')) continue;
    // The regular newsletter format is venue, billing, time. Preserve deviations for review,
    // rather than trying to publish guesses or newsletter prose.
    if (!/^[^,;.!?]+,/.test(cleaned) || cleaned.length > 240 || !starts.some((m) => !cleaned.slice(m.index + m[0].length).trim())) {
      reviewLines.push({ date: date.format(DATE_FORMAT), line, reason: 'nonstandard_listing_format' });
      continue;
    }
    const parsed = parseVenueLine(cleaned, date);
    if (!parsed.length) {
      reviewLines.push({ date: date.format(DATE_FORMAT), line, reason: 'parser_could_not_read_listing' });
      continue;
    }
    for (const event of parsed) {
      const warnings = new Set(event.parse_warnings);
      if (starts.length > 1) warnings.add('multiple_start_times');
      if (starts[0].index < cleaned.indexOf(',')) warnings.add('invalid_time_position');
      if (UNKNOWN.test(event.artist_display)) warnings.add('artist_missing');
      if (isMarked || /\b(?:cancell?ed|postponed|rescheduled|tentative|possibly)\b/i.test(cleaned)) {
        warnings.add('unconfirmed_or_changed_listing');
      }
      // Mailchimp output can contain promotions and prose with a comma and a clock time.
      // A confirmed venue must be supplied from AGG before any row can be eligible for publishing.
      candidates.push({ ...event, raw_block: line, parse_warnings: [...warnings] });
    }
  }
  if (!headingCount) throw new Error('No dated schedule blocks matched this issue; do not import');
  // The source puts the legend after some listings. Treat the entire affected
  // date as a human-review block, including listings after the legend.
  for (const event of candidates) {
    if (editorialHold) event.parse_warnings.push('edition_editorial_warning');
    if (confirmationLegendDates.has(event.date)) event.parse_warnings.push('date_confirmation_legend');
  }
  return { candidates, reviewLines };
}

function identity(event) {
  const title = normalize(event.artist_display || event.title);
  const venue = event.venue_profile_id ? `id:${event.venue_profile_id}` : `name:${normalize(event.venue_name)}`;
  return title && event.date ? `${event.date}|${venue}|${title}` : null;
}

function planMoondogEmailImport({
  text, issueDate, today, knownVenues = [], existingEvents = [], isCorrection = false,
}) {
  if (!dayjs(today, DATE_FORMAT, true).isValid()) throw new Error('A valid today (YYYY-MM-DD, Denver local) is required');
  const { candidates, reviewLines } = extractEmailEvents(text, issueDate);
  const venues = new Map();
  for (const entry of knownVenues) {
    if (!entry?.id || !entry.display_name) continue;
    for (const name of [entry.display_name, ...(entry.aliases || [])]) {
      const key = normalize(name);
      if (!key || (venues.has(key) && venues.get(key)?.id === entry.id)) continue;
      venues.set(key, venues.has(key) ? null : entry);
    }
  }

  const rows = candidates.filter((event) => event.date >= today).map((event) => {
    const venue = venues.get(normalize(event.venue_name));
    return venue ? { ...event, venue_profile_id: venue.id } : event;
  });
  const byIdentity = new Map();
  const identitiesByVenueSlot = new Map();
  const venueSlot = (event, time) => event.venue_profile_id && time
    ? `${event.date}|${event.venue_profile_id}|${time}` : null;
  const group = (events) => {
    const result = new Map();
    for (const event of events) {
      const key = identity(event);
      if (key) result.set(key, [...(result.get(key) || []), event]);
    }
    return result;
  };
  const fromExisting = existingEvents.map((event) => {
    if (event.venue_profile_id) return event;
    const venue = venues.get(normalize(event.venue_name));
    return venue ? { ...event, venue_profile_id: venue.id } : event;
  });
  const existing = group(fromExisting);
  const malformed = reviewLines.filter((item) => !item.date || item.date >= today);
  const out = { eligible: [], unchanged: [], correctionCandidates: [], review: [], reviewLines: malformed };
  for (const event of rows) {
    const key = identity(event);
    if (!key) continue;
    const time = timeKey(event.start_time);
    if (!byIdentity.has(key)) byIdentity.set(key, new Set());
    byIdentity.get(key).add(time);

    const slot = venueSlot(event, time);
    if (!slot) continue;
    if (!identitiesByVenueSlot.has(slot)) identitiesByVenueSlot.set(slot, new Set());
    identitiesByVenueSlot.get(slot).add(key);
  }

  const seen = new Set();
  for (const event of rows) {
    const key = identity(event);
    const time = timeKey(event.start_time);
    const keyAtTime = `${key}|${time}`;
    if (seen.has(keyAtTime) && !event.parse_warnings.length) continue;
    if (!event.parse_warnings.length) seen.add(keyAtTime);
    const matches = existing.get(key) || [];
    const sameTime = matches.filter((match) => timeKey(match.start_time) === time);
    const eventWithReason = (reason) => ({ ...event, reason });
    const preciseCorrection = isCorrection && event.venue_profile_id && time &&
      byIdentity.get(key)?.size === 1 && !event.parse_warnings.some((warning) =>
        ['multiple_start_times', 'multiple_times', 'invalid_time_position'].includes(warning)
      ) && matches.length === 1 && matches[0].source === 'moondog' &&
      timeKey(matches[0].start_time) && !sameTime.length;
    if (preciseCorrection) {
      // Fingerprints round time to a quarter hour; only the exact source clock
      // time can establish whether this listing already matches the original.
      // Corrections are never published, including when the original is staged.
      const prior = matches[0];
      out.correctionCandidates.push({
        ...event,
        ...(prior.is_staged
          ? { existing_import_event_id: prior.id, existing_batch_id: prior.batch_id }
          : { existing_event_id: prior.id }),
        old_start_time: prior.start_time,
      });
    } else if ((identitiesByVenueSlot.get(venueSlot(event, time))?.size || 0) > 1) {
      // Distinct titles may be alternate names or legitimately separate sets.
      // Neither title should win based on its order in the newsletter.
      if (sameTime.length && !event.parse_warnings.length && byIdentity.get(key)?.size === 1) {
        out.unchanged.push(event);
      } else {
        out.review.push(eventWithReason('conflicting_titles_at_slot'));
      }
    } else if (event.parse_warnings.length) out.review.push(eventWithReason('parser_warning'));
    else if (!event.venue_profile_id) out.review.push(eventWithReason('unverified_venue'));
    else if (byIdentity.get(key)?.size > 1) out.review.push(eventWithReason('multiple_start_times_in_issue'));
    else if (time && sameTime.length) out.unchanged.push(event);
    else if (matches.length) {
      out.review.push(eventWithReason('conflicting_existing_listing'));
    } else {
      out.eligible.push(event);
    }
  }

  return out;
}

module.exports = { extractEmailEvents, planMoondogEmailImport, moondogEventIdentity: identity };
