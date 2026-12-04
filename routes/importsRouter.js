const express = require('express');
const dayjs = require('dayjs');
const utc = require('dayjs/plugin/utc');
const timezone = require('dayjs/plugin/timezone');
const customParseFormat = require('dayjs/plugin/customParseFormat');
const { parseMoondogCalendar } = require('../utils/parseMoondogCalendar');
const { planMoondogEmailImport, moondogEventIdentity } = require('../utils/planMoondogEmailImport');
const { checkIntakeToken, readIntake } = require('../utils/moondogAutomationIntake');
const { mapGoogleCalendarEvents } = require('../utils/googleCalendarImport');
const { ensureAuth, requireAdmin } = require('../middleware/auth');
const { DEFAULT_REGION, normalizeRegion, inferRegionFromText } = require('../utils/regions');
const { findVenueProfileByInput, normalizeVenueName } = require('../utils/venueProfiles');
const {
  duplicateWarningForLevel,
  findDuplicateCandidates,
  jaccardSimilarity,
  scorePotentialDuplicate,
} = require('../utils/eventDuplicateDetection');
const { attachEventImageFields, isDefaultImage, isUsableImageValue } = require('../utils/eventImages');
const slugify = require('../utils/slugify');
const { sendImportBatchSummaryEmail } = require('../models/mailer');

dayjs.extend(utc);
dayjs.extend(timezone);
dayjs.extend(customParseFormat);

const knex = require('../db/knex');

const importsRouter = express.Router();

const SOURCE_CONFIG = {
  moondog: {
    label: 'Provided by Moondog',
    ownerEmail: 'mike@moondogmusicshop.com',
    defaultRegion: DEFAULT_REGION,
    defaultPoster: 'https://alpinegg-posters.s3.us-east-2.amazonaws.com/promoters/moondog-music-shop.png',
  },
  profile: {
    label: 'Provided by Alpine Groove Guide',
    ownerEmail: null,
    defaultRegion: DEFAULT_REGION,
    defaultPoster: 'https://app.alpinegrooveguide.com/alpine_groove_guide_favicon.png',
  },
  google_calendar: {
    label: 'Imported from Google Calendar',
    ownerEmail: null,
    defaultRegion: DEFAULT_REGION,
    defaultPoster: 'https://app.alpinegrooveguide.com/alpine_groove_guide_favicon.png',
  },
};

const GOOGLE_CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.readonly';

const normalizeInsertedId = (insertResult) => {
  if (!Array.isArray(insertResult)) return insertResult;
  const first = insertResult[0];
  if (first && typeof first === 'object' && 'id' in first) {
    return first.id;
  }
  return first;
};

const countWarnings = (events) => {
  return events.reduce((total, event) => {
    if (!Array.isArray(event.parse_warnings)) return total;
    return total + event.parse_warnings.length;
  }, 0);
};

const appendWarning = (event, warning) => {
  const warnings = Array.isArray(event.parse_warnings) ? [...event.parse_warnings] : [];
  if (!warnings.includes(warning)) warnings.push(warning);
  return {
    ...event,
    parse_warnings: warnings,
  };
};

const appendWarnings = (event, warningsToAdd = []) => {
  return warningsToAdd.reduce((nextEvent, warning) => appendWarning(nextEvent, warning), event);
};

const cleanPosterInput = (value) => {
  const cleaned = cleanOptionalImportText(value, 255);
  if (!cleaned) return null;
  if (['tbd', 'tba', 'n/a', 'na', 'none', 'null'].includes(cleaned.toLowerCase())) {
    return null;
  }
  if (isDefaultImage(cleaned)) {
    return null;
  }
  return cleaned;
};

const getImportWarnings = (event = {}) => {
  const value = event.parse_warnings || [];
  if (Array.isArray(value)) return value.filter(Boolean);
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter(Boolean) : [];
  } catch {
    return value
      .split('\n')
      .map((item) => item.trim())
      .filter(Boolean);
  }
};

const isDuplicateImportWarning = (warning) => String(warning || '').startsWith('duplicate_');
const hasAutomationWarning = (event) => getImportWarnings(event).some((warning) => String(warning).startsWith('automation_'));
const isAutomationCorrection = (event) => getImportWarnings(event).includes('automation_possible_time_correction');

const isLikelyUrl = (value) => {
  const trimmed = String(value || '').trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    return ['http:', 'https:'].includes(parsed.protocol);
  } catch {
    return false;
  }
};

const evaluateImportEventReadiness = (event = {}) => {
  const warnings = getImportWarnings(event);
  const blocking = [];
  const advisory = [];

  if (!String(event.title || event.artist_display || '').trim()) blocking.push('missing_title');
  if (!String(event.date || '').trim()) blocking.push('missing_date');
  if (!String(event.start_time || event.time || event.start_at || '').trim()) blocking.push('missing_start_time');
  if (!String(event.venue_name || event.venue || event.location || '').trim() && !event.venue_profile_id) {
    blocking.push('missing_venue');
  }
  if (!String(event.region || '').trim()) blocking.push('missing_region');

  const hasLocationData = Boolean(
    String(event.address || event.venue_address || event.location || event.city || '').trim() ||
    event.venue_profile_id ||
    String(event.venue_name || event.venue || '').trim()
  );
  if (!hasLocationData) advisory.push('missing_location_data');

  if (!String(event.artist_display || event.artist || '').trim()) advisory.push('missing_artist');

  const poster = String(event.poster || '').trim();
  if (poster && !isUsableImageValue(poster, { allowDefault: true })) {
    blocking.push('broken_image_url');
  }

  if (event.website && !isLikelyUrl(event.website)) advisory.push('invalid_website_url');
  if (event.website_link && !isLikelyUrl(event.website_link)) advisory.push('invalid_ticket_url');

  const duplicateWarnings = warnings.filter(isDuplicateImportWarning);
  if (duplicateWarnings.length) advisory.push('possible_duplicate');
  if (hasAutomationWarning(event)) advisory.push('automation_needs_review');
  if (isAutomationCorrection(event)) blocking.push('automation_edit_original_event');

  const state = blocking.length
    ? 'blocked'
    : duplicateWarnings.length
      ? 'possible_duplicate'
      : advisory.length
        ? 'has_warning'
        : 'ready';

  return {
    state,
    ready: blocking.length === 0 && duplicateWarnings.length === 0,
    canBulkAcceptWithWarnings: blocking.length === 0,
    blocking,
    advisory,
    warnings,
  };
};

const selectedImportIds = (rawIds) => {
  if (!Array.isArray(rawIds)) return [];
  return [...new Set(
    rawIds
      .map((id) => Number(id))
      .filter((id) => Number.isInteger(id) && id > 0)
  )];
};

const getVenueProfileCacheKey = ({ venueProfileId, venueName } = {}) => {
  const parsedId = parseOptionalProfileId(venueProfileId);
  if (parsedId) return `id:${parsedId}`;
  return `name:${normalizeVenueName(venueName)}`;
};

const resolveVenueProfileForImport = async (db, cache, { venueProfileId, venueName } = {}) => {
  const key = getVenueProfileCacheKey({ venueProfileId, venueName });
  if (!key || key === 'name:') return null;
  if (!cache.has(key)) {
    const venue = await findVenueProfileByInput(db, { venueProfileId, venueName });
    cache.set(key, venue || null);
  }
  return cache.get(key);
};

const resolveImportPoster = ({ explicitPoster, venueProfile, profileDefaultPoster, sourceDefaultPoster }) => (
  cleanPosterInput(explicitPoster) ||
  cleanPosterInput(venueProfile?.profile_image) ||
  cleanPosterInput(profileDefaultPoster) ||
  cleanPosterInput(sourceDefaultPoster)
);

const getDuplicateRejectedRows = async (source, parsedEvents) => {
  const fingerprints = parsedEvents
    .map((event) => event.fingerprint)
    .filter(Boolean);

  if (!fingerprints.length) return new Map();

  const existingEvents = await knex('events')
    .select('id', 'source_fingerprint')
    .where({ source })
    .whereIn('source_fingerprint', fingerprints)
    .catch((error) => {
      if (error?.code === '42703') {
        return [];
      }
      throw error;
    });

  const existingImportEvents = await knex('import_events')
    .select('id', 'fingerprint', 'promoted_event_id')
    .where({ source })
    .whereIn('fingerprint', fingerprints)
    .andWhere(function() {
      this.whereIn('status', ['pending', 'accepted'])
        .orWhereNotNull('promoted_event_id');
    });

  const rejected = new Map();
  const eventFingerprints = new Set(existingEvents.map((event) => event.source_fingerprint));
  const importFingerprints = new Set(existingImportEvents.map((event) => event.fingerprint));
  const seenInThisBatch = new Set();

  parsedEvents.forEach((event, index) => {
    if (!event.fingerprint) return;

    if (eventFingerprints.has(event.fingerprint)) {
      rejected.set(index, 'duplicate_existing_event');
      return;
    }

    if (importFingerprints.has(event.fingerprint)) {
      rejected.set(index, 'duplicate_existing_import');
      return;
    }

    if (seenInThisBatch.has(event.fingerprint)) {
      rejected.set(index, 'duplicate_in_batch');
      return;
    }

    seenInThisBatch.add(event.fingerprint);
  });

  return rejected;
};

const resolveSourceOwnerUserId = async (db, source, batch) => {
  const sourceConfig = SOURCE_CONFIG[source] || {};
  const ownerEmail = String(sourceConfig.ownerEmail || '').trim().toLowerCase();

  if (ownerEmail) {
    const owner = await db('users')
      .select('id')
      .whereRaw('LOWER(TRIM(email)) = ?', [ownerEmail])
      .first();

    if (!owner) {
      console.warn(`[IMPORT PROMOTE] source owner not found for ${source}: ${ownerEmail}`);
      return null;
    }

    return owner.id;
  }

  return null;
};

const canManageBatch = (req, batch) => (
  Boolean(req.user?.is_admin) || (
    batch?.created_by_user_id &&
    req.user?.id &&
    Number(batch.created_by_user_id) === Number(req.user.id)
  )
);

const IMPORT_PROFILE_TYPES = ['artist', 'venue', 'promoter'];

const canUseBulkImport = async (req) => {
  if (req.user?.is_admin) return true;
  const userId = req.user?.id;
  if (!userId) return false;
  const profile = await knex('artists')
    .select('id')
    .where({ user_id: userId })
    .whereIn('profile_type', IMPORT_PROFILE_TYPES)
    .whereNull('deleted_at')
    .first();
  return Boolean(profile);
};

const requireBulkImportAccess = async (req, res) => {
  if (await canUseBulkImport(req)) return true;
  res.status(403).json({
    message: 'Bulk imports are available to artist, venue, promoter, and admin accounts. Create a public profile first, or use the single-event submission form.',
  });
  return false;
};

const createImportBatchFromParsedEvents = async (
  req,
  res,
  source,
  parsedEvents,
  {
    rawText,
    defaults = {},
    sourceName,
    sourceUrl,
    automation,
  } = {}
) => {
  try {
    if (!Array.isArray(parsedEvents)) {
      return res.status(400).json({ message: 'Parsed events are required.' });
    }

    const sourceConfig = SOURCE_CONFIG[source];
    if (!sourceConfig) {
      return res.status(400).json({ message: 'Unsupported import source.' });
    }
    if (source !== 'moondog' && !(await canUseBulkImport(req))) {
      return res.status(403).json({
        message: 'Bulk imports are available to artist, venue, promoter, and admin accounts. Create a public profile first, or use the single-event submission form.',
      });
    }

    const promoterEnv = source === 'moondog' ? process.env.MOONDOG_PROMOTER_ID : null;
    const promoterId = promoterEnv && Number.isInteger(Number(promoterEnv))
      ? Number(promoterEnv)
      : null;
    if (source === 'moondog' && !promoterId) {
      console.warn('promoter_unassigned');
    }

    const duplicateRejectedRows = await getDuplicateRejectedRows(source, parsedEvents);
    const ownerPolicy = defaults.owner_policy === 'personal_calendar' ? 'personal_calendar' : 'no_owner';
    const ownerUserId = ownerPolicy === 'personal_calendar' ? req.user?.id || null : null;
    const defaultArtistProfileId = parseOptionalProfileId(defaults.artist_profile_id);
    const defaultVenueProfileId = parseOptionalProfileId(defaults.venue_profile_id);
    let profileDefaults = {
      owner_policy: ownerPolicy,
      user_id: ownerUserId,
      artist_profile_id: defaultArtistProfileId,
      venue_profile_id: defaultVenueProfileId,
      artist_display: cleanOptionalImportText(defaults.artist_display, 255),
      venue_name: cleanOptionalImportText(defaults.venue_name, 255),
      location: cleanOptionalImportText(defaults.location || defaults.venue_name, 255),
      address: cleanOptionalImportText(defaults.address, 255),
      city: cleanOptionalImportText(defaults.city, 255),
      website: cleanOptionalImportText(defaults.website, 255),
      website_link: cleanOptionalImportText(defaults.website_link, 255),
      age_policy: cleanOptionalImportText(defaults.age_policy, 120),
      poster: cleanPosterInput(defaults.poster),
      region: normalizeRegion(defaults.region, sourceConfig.defaultRegion || DEFAULT_REGION),
    };

    if (defaultArtistProfileId) {
      const artist = await knex('artists')
        .select('id', 'display_name', 'website', 'profile_image', 'home_region', 'user_id')
        .where({ id: defaultArtistProfileId, profile_type: 'artist' })
        .whereNull('deleted_at')
        .first();

      if (!artist) {
        return res.status(400).json({ message: 'Selected artist profile was not found.' });
      }
      if (!req.user?.is_admin && artist.user_id !== req.user?.id) {
        return res.status(403).json({ message: 'You can only import with profiles you manage.' });
      }

      profileDefaults = {
        ...profileDefaults,
        artist_profile_id: artist.id,
        artist_display: profileDefaults.artist_display || artist.display_name || null,
        website: profileDefaults.website || artist.website || null,
        website_link: profileDefaults.website_link || profileDefaults.website || artist.website || null,
        poster: profileDefaults.poster || artist.profile_image || null,
        region: normalizeRegion(profileDefaults.region, artist.home_region || sourceConfig.defaultRegion || DEFAULT_REGION),
      };
    }

    if (defaultVenueProfileId) {
      const venue = await knex('artists')
        .select('id', 'display_name', 'venue_address', 'venue_city', 'website', 'age_policy', 'profile_image', 'home_region', 'user_id')
        .where({ id: defaultVenueProfileId, profile_type: 'venue' })
        .whereNull('deleted_at')
        .first();

      if (!venue) {
        return res.status(400).json({ message: 'Selected venue profile was not found.' });
      }
      if (!req.user?.is_admin && venue.user_id !== req.user?.id) {
        return res.status(403).json({ message: 'You can only import with profiles you manage.' });
      }

      profileDefaults = {
        ...profileDefaults,
        venue_profile_id: venue.id,
        venue_name: profileDefaults.venue_name || venue.display_name || null,
        location: profileDefaults.location || venue.display_name || null,
        address: profileDefaults.address || venue.venue_address || null,
        city: profileDefaults.city || venue.venue_city || null,
        website: profileDefaults.website || venue.website || null,
        website_link: profileDefaults.website_link || profileDefaults.website || venue.website || null,
        age_policy: profileDefaults.age_policy || venue.age_policy || null,
        poster: profileDefaults.poster || venue.profile_image || null,
        region: normalizeRegion(profileDefaults.region, venue.home_region || sourceConfig.defaultRegion || DEFAULT_REGION),
      };
    }

    const venueProfileCache = new Map();
    let stagedEvents = [];
    for (let index = 0; index < parsedEvents.length; index += 1) {
      const event = parsedEvents[index];
      const duplicateWarning = duplicateRejectedRows.get(index);
      const venueProfile = automation && !event.venue_profile_id ? null : await resolveVenueProfileForImport(knex, venueProfileCache, {
        venueProfileId: event.venue_profile_id || profileDefaults.venue_profile_id,
        venueName: event.venue_name || profileDefaults.venue_name,
      });
      const resolvedVenueName = venueProfile?.display_name || event.venue_name || profileDefaults.venue_name || null;
      const eventWithDefaults = {
        ...event,
        artist_display: event.artist_display || profileDefaults.artist_display,
        artist_profile_id: event.artist_profile_id || profileDefaults.artist_profile_id,
        venue_name: resolvedVenueName,
        location: event.location || profileDefaults.location || resolvedVenueName,
        address: event.address || profileDefaults.address || venueProfile?.venue_address || null,
        city: event.city || profileDefaults.city || venueProfile?.venue_city || null,
        website: event.website || profileDefaults.website || venueProfile?.website || null,
        website_link: event.website_link || profileDefaults.website_link || event.website || profileDefaults.website || venueProfile?.website || null,
        age_policy: event.age_policy || profileDefaults.age_policy,
        poster: resolveImportPoster({
          explicitPoster: event.poster,
          venueProfile,
          profileDefaultPoster: profileDefaults.poster,
          sourceDefaultPoster: sourceConfig.defaultPoster,
        }),
        venue_profile_id: venueProfile?.id || event.venue_profile_id || profileDefaults.venue_profile_id || null,
        region: event.region || profileDefaults.region || venueProfile?.home_region || sourceConfig.defaultRegion || DEFAULT_REGION,
      };

      stagedEvents.push(duplicateWarning ? appendWarning(eventWithDefaults, duplicateWarning) : eventWithDefaults);
    }

    const duplicateCandidates = await findDuplicateCandidates(knex, stagedEvents);
    stagedEvents = stagedEvents.map((event, index) => {
      const matches = duplicateCandidates.get(index) || [];
      if (!matches.length) return event;

      const warnings = matches.map((match) => duplicateWarningForLevel(match.level));
      return appendWarnings(event, warnings);
    });
    const warningCount = countWarnings(stagedEvents);

    const batchResult = await knex.transaction(async (trx) => {
      if (automation && ['pg', 'postgresql'].includes(trx.client.config.client)) {
        // Serialize Moondog automated inserts from overlapping editions. A concurrent
        // replay of the same Gmail message is also protected by the unique constraint.
        await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', ['agg:moondog-staging']);
      }
      const insertBatch = trx('import_batches')
        .insert({
          source,
          source_name: cleanOptionalImportText(sourceName || defaults.source_name, 160),
          source_url: cleanOptionalImportText(sourceUrl || defaults.source_url, 500),
          raw_text: rawText || '',
          created_by_user_id: automation ? null : req.user?.id || null,
          ...(automation ? {
            source_message_id: automation.messageId,
            source_issue_date: automation.issueDate,
            automation_publish_clean: automation.mode === 'publish_clean' && !automation.isCorrection,
            automation_review_lines: JSON.stringify(automation.reviewLines),
          } : {}),
        });
      if (automation) insertBatch.onConflict(['source', 'source_message_id']).ignore();
      const insertedBatch = await insertBatch.returning('id');
      const resolvedBatchId = normalizeInsertedId(insertedBatch);
      if (automation && !resolvedBatchId) {
        const existing = await trx('import_batches')
          .select('id')
          .where({ source, source_message_id: automation.messageId })
          .first();
        if (!existing) throw new Error('Moondog batch could not be resolved after deduplication');
        return { batchId: existing.id, replay: true };
      }

      const rows = stagedEvents.map((event, index) => ({
        batch_id: resolvedBatchId,
        // A precise correction is a review note, not a second event. A rounded
        // fingerprint collision must not hide it or discard the review row.
        status: duplicateRejectedRows.has(index) && !(automation && isAutomationCorrection(event))
          ? 'rejected' : 'pending',
        promoter_id: promoterId,
        source,
        user_id: event.user_id || profileDefaults.user_id || null,
        venue_name: event.venue_name,
        title: event.title || null,
        artist_display: event.artist_display,
        artist_profile_id: event.artist_profile_id || null,
        start_at: event.start_at,
        date: event.date,
        start_time: event.start_time,
        end_time: event.end_time || null,
        region: event.region,
        venue_profile_id: event.venue_profile_id || null,
        location: event.location || null,
        address: event.address || null,
        city: event.city || null,
        website: event.website || null,
        website_link: event.website_link || null,
        description: event.description || null,
        genre: event.genre || null,
        age_policy: event.age_policy || null,
        poster: event.poster || null,
        raw_block: event.raw_block,
        parse_warnings: JSON.stringify(event.parse_warnings || []),
        fingerprint: event.fingerprint,
      }));

      let toInsert = rows;
      if (automation) {
        const hashes = [...new Set(rows.map((row) => row.fingerprint).filter(Boolean))];
        const currentlyStaged = hashes.length ? await trx('import_events').select('fingerprint')
          .where({ source }).whereIn('fingerprint', hashes)
          .andWhere(function stagedOrPromoted() {
            this.whereIn('status', ['pending', 'accepted']).orWhereNotNull('promoted_event_id');
          }) : [];
        const existingFingerprints = new Set(currentlyStaged.map((row) => row.fingerprint));
        toInsert = rows.filter((row) =>
          isAutomationCorrection(row) || !existingFingerprints.has(row.fingerprint)
        );
      }
      if (toInsert.length) await trx('import_events').insert(toInsert);

      return { batchId: resolvedBatchId, replay: false, rowCount: toInsert.length };
    });

    const publication = automation && automation.mode === 'publish_clean' && !automation.isCorrection
      ? await publishCleanMoondogBatch(batchResult.batchId)
      : null;
    if (batchResult.replay) {
      return res.json(publication ? { ...batchResult, ...publication } : {
        batchId: batchResult.batchId, replay: true,
      });
    }
    return res.status(201).json({
      batchId: batchResult.batchId,
      parsedCount: parsedEvents.length,
      warningCount,
      ...(automation ? { stagedCount: batchResult.rowCount, stagedForReview: true, publishedCount: 0, ...publication } : {}),
    });
  } catch (error) {
    console.error('Error creating import batch:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
};

const createImportBatch = async (req, res, source) => {
  const { raw_text, defaults = {}, source_name, source_url } = req.body;
  if (!raw_text || typeof raw_text !== 'string') {
    return res.status(400).json({ message: 'raw_text is required' });
  }

  const parsedEvents = parseMoondogCalendar(raw_text);
  return createImportBatchFromParsedEvents(req, res, source, parsedEvents, {
    rawText: raw_text,
    defaults,
    sourceName: source_name,
    sourceUrl: source_url,
  });
};

const getFrontendBaseUrl = () => (
  process.env.FRONTEND_BASE_URL ||
  process.env.FRONTEND_URL ||
  process.env.CORS_ORIGIN ||
  'https://app.alpinegrooveguide.com'
).replace(/\/+$/, '');

const getBackendBaseUrl = (req) => (
  process.env.BACKEND_BASE_URL ||
  process.env.API_BASE_URL ||
  `${req.protocol}://${req.get('host')}`
).replace(/\/+$/, '');

const getGoogleRedirectUri = (req) => (
  process.env.GOOGLE_CALENDAR_REDIRECT_URI ||
  `${getBackendBaseUrl(req)}/api/imports/google/callback`
);

const getGoogleConfig = (req) => {
  const clientId = process.env.GOOGLE_CALENDAR_CLIENT_ID || process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CALENDAR_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET;
  const redirectUri = getGoogleRedirectUri(req);
  return { clientId, clientSecret, redirectUri };
};

const requireGoogleConfig = (req, res) => {
  const config = getGoogleConfig(req);
  if (!config.clientId || !config.clientSecret) {
    res.status(500).json({
      message: 'Google Calendar import is not configured yet. Add GOOGLE_CALENDAR_CLIENT_ID and GOOGLE_CALENDAR_CLIENT_SECRET.',
    });
    return null;
  }
  return config;
};

const googleAuthHeaders = (req) => {
  const token = req.session?.googleCalendar?.access_token;
  if (!token) return null;
  return { Authorization: `Bearer ${token}` };
};

const isGoogleTokenExpired = (req) => {
  const expiresAt = req.session?.googleCalendar?.expires_at;
  return !expiresAt || Date.now() > Number(expiresAt) - 60_000;
};

const refreshGoogleAccessToken = async (req) => {
  const refreshToken = req.session?.googleCalendar?.refresh_token;
  if (!refreshToken) return false;

  const { clientId, clientSecret } = getGoogleConfig(req);
  if (!clientId || !clientSecret) return false;

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    req.session.googleCalendar = null;
    return false;
  }

  req.session.googleCalendar = {
    ...req.session.googleCalendar,
    access_token: data.access_token,
    expires_at: Date.now() + Number(data.expires_in || 3600) * 1000,
  };
  return true;
};

const ensureGoogleCalendarToken = async (req, res) => {
  if (!req.session?.googleCalendar?.access_token) {
    res.status(401).json({ message: 'Connect Google Calendar before importing.' });
    return false;
  }

  if (isGoogleTokenExpired(req)) {
    const refreshed = await refreshGoogleAccessToken(req);
    if (!refreshed) {
      res.status(401).json({ message: 'Google Calendar access expired. Reconnect Google Calendar.' });
      return false;
    }
  }

  return true;
};

const fetchGoogleJson = async (req, url) => {
  const headers = googleAuthHeaders(req);
  if (!headers) {
    const error = new Error('Google Calendar is not connected.');
    error.status = 401;
    throw error;
  }

  const response = await fetch(url, { headers });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data?.error?.message || data?.message || 'Google Calendar request failed.');
    error.status = response.status;
    throw error;
  }
  return data;
};

const automationStageMoondog = async (req, res) => {
  const configuredToken = process.env.MOONDOG_AUTOMATION_TOKEN;
  if (!configuredToken) return res.status(404).json({ message: 'Not found' });
  if (!checkIntakeToken(req.get('authorization'), configuredToken)) {
    return res.status(401).json({ message: 'Unauthorized' });
  }
  const input = readIntake(req.body);
  if (input.error) return res.status(400).json({ message: input.error });
  if (input.mode !== 'preview' && process.env.MOONDOG_AUTOMATION_STAGE_ENABLED !== 'true') {
    return res.status(403).json({ message: 'Only Moondog preview is enabled' });
  }
  if (input.mode === 'publish_clean' && process.env.MOONDOG_AUTOMATION_PUBLISH_ENABLED !== 'true') {
    return res.status(403).json({ message: 'Automatic Moondog publishing is disabled' });
  }
  try {
    if (input.mode !== 'preview') {
      const existing = await knex('import_batches').select('id')
        .where({ source: 'moondog', source_message_id: input.messageId }).first();
      if (existing) {
        const publication = input.mode === 'publish_clean' && !input.isCorrection
          ? await publishCleanMoondogBatch(existing.id)
          : null;
        return res.json({ batchId: existing.id, replay: true, ...publication });
      }
    }

    const [knownVenues, aliases, existing, staged] = await Promise.all([
      knex('artists').select('id', 'display_name', 'home_region')
        .where({ profile_type: 'venue', is_approved: true }).whereNull('deleted_at'),
      knex('venue_aliases').select('venue_profile_id', 'normalized_alias').where({ is_verified: true }),
      knex('events').select('id', 'title', 'date', 'start_time', 'venue_name', 'venue_profile_id', 'source', 'source_fingerprint')
        .whereBetween('date', [input.today, input.endDate]),
      knex('import_events').select('id', 'batch_id', 'title', 'artist_display', 'date', 'start_time', 'venue_name', 'venue_profile_id', 'source')
        .where({ source: 'moondog' }).whereIn('status', ['pending', 'accepted']).whereNull('promoted_event_id')
        .whereBetween('date', [input.today, input.endDate]),
    ]);
    const byVenue = new Map();
    for (const row of aliases) {
      if (!byVenue.has(row.venue_profile_id)) byVenue.set(row.venue_profile_id, []);
      byVenue.get(row.venue_profile_id).push(row.normalized_alias);
    }
    const venuesWithAliases = knownVenues.map((venue) => ({ ...venue, aliases: byVenue.get(venue.id) || [] }));
    const datePart = (value) => value instanceof Date
      ? value.toISOString().slice(0, 10)
      : String(value || '').slice(0, 10);
    const existingEvents = [...existing, ...staged.map((event) => ({ ...event, is_staged: true }))]
      .map((event) => ({ ...event, date: datePart(event.date) }));

    let plan;
    try { plan = planMoondogEmailImport({ ...input, knownVenues: venuesWithAliases, existingEvents }); }
    catch (error) { return res.status(422).json({ message: error.message }); }
    const batchSummary = {
      cleanCount: plan.eligible.length,
      unchangedCount: plan.unchanged.length,
      reviewCount: plan.review.length + plan.reviewLines.length + plan.correctionCandidates.length,
      correctionCount: plan.correctionCandidates.length,
      publishedCount: 0,
    };
    if (input.mode === 'preview') return res.json({ ...batchSummary, preview: true });

    const venueById = new Map(knownVenues.map((venue) => [venue.id, venue]));
    const queued = [
      ...plan.eligible,
      ...plan.review.map((event) => appendWarning(event, 'automation_' + event.reason)),
      ...plan.correctionCandidates.map((event) => appendWarning(event, 'automation_possible_time_correction')),
    ].map((event) => ({
      ...event,
      ...(venueById.get(event.venue_profile_id)?.home_region ? { region: venueById.get(event.venue_profile_id).home_region } : {}),
    }));
    if (!queued.length && !plan.reviewLines.length) return res.json({ ...batchSummary, stagedForReview: false });

    const automateReviewLines = [
      ...plan.reviewLines,
      ...plan.correctionCandidates.map((event) => ({
        line: event.raw_block,
        date: event.date,
        existing_event_id: event.existing_event_id,
        existing_import_event_id: event.existing_import_event_id,
        existing_batch_id: event.existing_batch_id,
        old_start_time: event.old_start_time,
        start_time: event.start_time,
        reason: 'possible_time_correction',
      })),
    ];
    // Keeping the original email (including subscriber boilerplate and identifiers) is not necessary.
    const listingText = [...new Set(queued.map(({ raw_block }) => raw_block))].join('\n');
    return createImportBatchFromParsedEvents(req, res, 'moondog', queued, {
      rawText: listingText,
      sourceName: 'Moondog newsletter ' + input.issueDate,
      sourceUrl: input.sourceUrl,
      automation: { ...input, reviewLines: automateReviewLines },
    });
  } catch (error) {
    console.error('Error staging automated Moondog batch:', error.message);
    return res.status(500).json({ message: 'Unable to stage Moondog newsletter' });
  }
};

importsRouter.post('/automation/moondog/stage', automationStageMoondog);
importsRouter.post('/moondog', requireAdmin, (req, res) => createImportBatch(req, res, 'moondog'));
importsRouter.post('/profile', ensureAuth, (req, res) => createImportBatch(req, res, 'profile'));

importsRouter.get('/google/status', ensureAuth, async (req, res) => {
  if (!(await requireBulkImportAccess(req, res))) return;
  const connected = Boolean(req.session?.googleCalendar?.access_token);
  return res.json({
    connected,
    expires_at: req.session?.googleCalendar?.expires_at || null,
  });
});

importsRouter.get('/google/connect', ensureAuth, async (req, res) => {
  if (!(await requireBulkImportAccess(req, res))) return;
  const config = requireGoogleConfig(req, res);
  if (!config) return;

  const state = `${req.user.id}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  req.session.googleCalendarOAuthState = state;

  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: 'code',
    scope: GOOGLE_CALENDAR_SCOPE,
    access_type: 'offline',
    include_granted_scopes: 'true',
    prompt: 'select_account consent',
    state,
  });
  if (req.user?.email) {
    params.set('login_hint', String(req.user.email).trim().toLowerCase());
  }

  return res.json({
    authUrl: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
  });
});

importsRouter.get('/google/callback', ensureAuth, async (req, res) => {
  try {
    const { code, state, error } = req.query;
    const redirectBase = `${getFrontendBaseUrl()}/admin/import`;
    if (error) {
      return res.redirect(`${redirectBase}?google=error&message=${encodeURIComponent(String(error))}`);
    }
    if (!code || !state || state !== req.session?.googleCalendarOAuthState) {
      return res.redirect(`${redirectBase}?google=error&message=${encodeURIComponent('Invalid Google Calendar OAuth response.')}`);
    }

    const config = getGoogleConfig(req);
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: config.redirectUri,
        code: String(code),
        grant_type: 'authorization_code',
      }),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.access_token) {
      return res.redirect(`${redirectBase}?google=error&message=${encodeURIComponent(data?.error_description || 'Unable to connect Google Calendar.')}`);
    }

    req.session.googleCalendarOAuthState = null;
    req.session.googleCalendar = {
      access_token: data.access_token,
      refresh_token: data.refresh_token || req.session.googleCalendar?.refresh_token || null,
      expires_at: Date.now() + Number(data.expires_in || 3600) * 1000,
      scope: data.scope || GOOGLE_CALENDAR_SCOPE,
      connected_at: new Date().toISOString(),
    };

    return res.redirect(`${redirectBase}?google=connected`);
  } catch (err) {
    console.error('Google Calendar callback failed:', err);
    return res.redirect(`${getFrontendBaseUrl()}/admin/import?google=error&message=${encodeURIComponent('Google Calendar connection failed.')}`);
  }
});

importsRouter.delete('/google/disconnect', ensureAuth, async (req, res) => {
  if (!(await requireBulkImportAccess(req, res))) return;
  req.session.googleCalendar = null;
  req.session.googleCalendarOAuthState = null;
  return res.json({ connected: false });
});

importsRouter.get('/google/calendars', ensureAuth, async (req, res) => {
  try {
    if (!(await requireBulkImportAccess(req, res))) return;
    if (!(await ensureGoogleCalendarToken(req, res))) return;
    const data = await fetchGoogleJson(
      req,
      'https://www.googleapis.com/calendar/v3/users/me/calendarList?minAccessRole=reader'
    );
    const calendars = Array.isArray(data.items) ? data.items.map((calendar) => ({
      id: calendar.id,
      summary: calendar.summary,
      description: calendar.description || null,
      primary: Boolean(calendar.primary),
      accessRole: calendar.accessRole,
      backgroundColor: calendar.backgroundColor || null,
    })) : [];
    return res.json({ calendars });
  } catch (err) {
    console.error('Google Calendar list failed:', err);
    return res.status(err.status || 500).json({ message: err.message || 'Unable to load Google calendars.' });
  }
});

importsRouter.get('/google/events', ensureAuth, async (req, res) => {
  try {
    if (!(await requireBulkImportAccess(req, res))) return;
    if (!(await ensureGoogleCalendarToken(req, res))) return;
    const calendarId = String(req.query.calendarId || '').trim();
    const timeMin = String(req.query.timeMin || '').trim();
    const timeMax = String(req.query.timeMax || '').trim();
    const calendarSummary = cleanOptionalImportText(req.query.calendarSummary, 160);

    if (!calendarId || !timeMin || !timeMax) {
      return res.status(400).json({ message: 'calendarId, timeMin, and timeMax are required.' });
    }

    const params = new URLSearchParams({
      timeMin: dayjs(timeMin).toISOString(),
      timeMax: dayjs(timeMax).toISOString(),
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: '250',
      showDeleted: 'false',
    });
    const encodedCalendarId = encodeURIComponent(calendarId);
    const data = await fetchGoogleJson(
      req,
      `https://www.googleapis.com/calendar/v3/calendars/${encodedCalendarId}/events?${params.toString()}`
    );

    const events = mapGoogleCalendarEvents(Array.isArray(data.items) ? data.items : [], {
      calendarId,
      calendarSummary,
    });
    const duplicateCandidates = await findDuplicateCandidates(knex, events);
    const previewEvents = events.map((event, index) => ({
      ...event,
      duplicate_warnings: (duplicateCandidates.get(index) || []).map((match) => ({
        level: match.level,
        reason: match.reason,
        existing_event_id: match.event?.id || null,
        existing_title: match.event?.title || null,
      })),
    }));

    return res.json({ events: previewEvents });
  } catch (err) {
    console.error('Google Calendar events preview failed:', err);
    return res.status(err.status || 500).json({ message: err.message || 'Unable to load Google Calendar events.' });
  }
});

importsRouter.post('/google/stage', ensureAuth, async (req, res) => {
  if (!(await requireBulkImportAccess(req, res))) return;
  const {
    events = [],
    defaults = {},
    calendar_id,
    calendar_summary,
    source_url,
  } = req.body || {};

  if (!Array.isArray(events) || !events.length) {
    return res.status(400).json({ message: 'Select at least one Google Calendar event to import.' });
  }

  const parsedEvents = events
    .slice(0, 250)
    .map((event) => ({
      ...event,
      parse_warnings: Array.isArray(event.parse_warnings) ? event.parse_warnings : [],
      raw_block: event.raw_block || JSON.stringify({
        google_event_id: event.google_event_id || null,
        google_calendar_id: calendar_id || event.google_calendar_id || null,
        calendar_summary: calendar_summary || event.calendar_summary || null,
      }),
    }));

  return createImportBatchFromParsedEvents(req, res, 'google_calendar', parsedEvents, {
    rawText: JSON.stringify({
      calendar_id,
      calendar_summary,
      imported_event_count: parsedEvents.length,
    }),
    defaults,
    sourceName: calendar_summary ? `Google Calendar: ${calendar_summary}` : 'Google Calendar import',
    sourceUrl: source_url || null,
  });
});

importsRouter.get('/recent', ensureAuth, async (req, res) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 12, 1), 50);
    const query = knex('import_batches as ib')
      .leftJoin('import_events as ie', 'ie.batch_id', 'ib.id')
      .select(
        'ib.id',
        'ib.source',
        'ib.source_name',
        'ib.source_url',
        'ib.status',
        'ib.created_at',
        'ib.completed_at',
        'ib.created_by_user_id',
        knex.raw('COUNT(ie.id)::int as event_count'),
        knex.raw("COUNT(*) FILTER (WHERE ie.status = 'pending')::int as pending_count"),
        knex.raw("COUNT(*) FILTER (WHERE ie.status = 'accepted' AND ie.promoted_event_id IS NULL)::int as accepted_count"),
        knex.raw("COUNT(*) FILTER (WHERE ie.status = 'rejected')::int as rejected_count"),
        knex.raw('COUNT(ie.promoted_event_id)::int as promoted_count'),
        knex.raw('MAX(COALESCE(ie.accepted_at, ie.rejected_at, ib.completed_at, ie.created_at, ib.created_at)) as last_activity_at')
      )
      .groupBy('ib.id')
      .orderBy('last_activity_at', 'desc')
      .limit(limit);

    if (!req.user?.is_admin) {
      query.where({ 'ib.created_by_user_id': req.user?.id });
    }

    const batches = await query;
    return res.json({ batches });
  } catch (error) {
    console.error('Error loading recent import batches:', error);
    return res.status(500).json({ message: 'Unable to load recent import batches.' });
  }
});

importsRouter.post('/shell-profiles', requireAdmin, async (req, res) => {
  try {
    const {
      display_name,
      profile_type,
      slug: requestedSlug,
      home_region,
      profile_image,
      website,
      venue_address,
      venue_city,
      venue_state,
      age_policy,
    } = req.body || {};

    const normalizedType = ['artist', 'venue', 'promoter'].includes(String(profile_type || '').toLowerCase())
      ? String(profile_type).toLowerCase()
      : 'artist';
    const displayName = cleanOptionalImportText(display_name, 255);
    if (!displayName) {
      return res.status(400).json({ message: 'Display name is required.' });
    }

    const baseSlug = slugify(requestedSlug || displayName);
    if (!baseSlug) {
      return res.status(400).json({ message: 'Could not generate a valid slug.' });
    }

    const existing = await knex('artists')
      .where({ slug: baseSlug })
      .whereNull('deleted_at')
      .first();

    if (existing) {
      if (existing.is_shell) {
        return res.json({
          profile: existing,
          message: 'A shell profile with this slug already exists.',
        });
      }
      return res.status(409).json({ message: 'A claimed or active profile with that slug already exists.' });
    }

    const [profile] = await knex('artists')
      .insert({
        user_id: null,
        display_name: displayName,
        slug: baseSlug,
        profile_type: normalizedType,
        bio: normalizedType === 'venue'
          ? `${displayName} is an unclaimed venue profile on Alpine Groove Guide.`
          : `${displayName} is an unclaimed artist profile on Alpine Groove Guide.`,
        contact_email: null,
        profile_image: cleanPosterInput(profile_image),
        website: cleanOptionalImportText(website, 255),
        home_region: normalizeRegion(home_region, DEFAULT_REGION),
        venue_address: normalizedType === 'venue' ? cleanOptionalImportText(venue_address, 255) : null,
        venue_city: normalizedType === 'venue' ? cleanOptionalImportText(venue_city, 255) : null,
        venue_state: normalizedType === 'venue' ? cleanOptionalImportText(venue_state, 64) : null,
        age_policy: normalizedType === 'venue' ? cleanOptionalImportText(age_policy, 80) : null,
        is_shell: true,
        shell_created_by_user_id: req.user?.id || null,
        is_approved: true,
        is_listed: true,
        is_pro: false,
        trial_active: false,
      })
      .returning('*');

    return res.status(201).json({ profile });
  } catch (error) {
    if (error?.code === '42703') {
      return res.status(500).json({ message: 'Shell profile migration has not been run yet.' });
    }
    console.error('Error creating shell profile:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
});

importsRouter.get('/duplicates/recent', requireAdmin, async (req, res) => {
  try {
    const { scorePotentialDuplicate } = require('../utils/eventDuplicateDetection');
    const limit = Math.min(Math.max(Number(req.query.limit) || 80, 1), 250);
    const events = await knex('events')
      .select('id', 'title', 'date', 'start_time', 'venue_name', 'location', 'region', 'source', 'source_label', 'source_fingerprint')
      .orderBy('created_at', 'desc')
      .limit(limit);

    const pairs = [];
    for (let i = 0; i < events.length; i += 1) {
      for (let j = i + 1; j < events.length; j += 1) {
        const match = scorePotentialDuplicate(events[i], events[j]);
        if (match) {
          pairs.push({
            event_a: events[i],
            event_b: events[j],
            confidence: match.level,
            score: Number(match.score.toFixed(3)),
            reason: match.reason,
            suggested_action: match.level === 'exact' || match.level === 'likely'
              ? 'review_merge_or_delete_duplicate'
              : 'review_manually',
          });
        }
      }
    }

    return res.json({
      scanned_count: events.length,
      duplicate_pairs: pairs.sort((a, b) => b.score - a.score),
    });
  } catch (error) {
    console.error('Error scanning duplicate events:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
});

const parseWarningsField = (value) => {
  if (value == null) return [];
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      return [];
    }
  }
  return [];
};

const shapeImportEventForResponse = async (db, source, event) => {
  const sourceConfig = SOURCE_CONFIG[source] || {};
  const venueProfile = await findVenueProfileByInput(db, {
    venueProfileId: event.venue_profile_id,
    venueName: event.venue_name || event.location,
  });
  const shaped = {
    ...event,
    venue_profile_id: event.venue_profile_id || venueProfile?.id || null,
    venue_profile_image: venueProfile?.profile_image || event.venue_profile_image || null,
    venue_profile_display_name: venueProfile?.display_name || event.venue_profile_display_name || null,
    source_image_url: sourceConfig.defaultPoster || null,
    parse_warnings: parseWarningsField(event.parse_warnings),
  };
  const withImages = attachEventImageFields(shaped);
  return {
    ...withImages,
    readiness: evaluateImportEventReadiness(withImages),
  };
};

const shapeDuplicateCandidate = (candidate) => ({
  level: candidate.level,
  score: Number(candidate.score || 0),
  reason: candidate.reason || null,
  event: candidate.event ? {
    id: candidate.event.id,
    title: candidate.event.title,
    slug: candidate.event.slug,
    date: candidate.event.date,
    start_time: candidate.event.start_time,
    end_time: candidate.event.end_time,
    venue_name: candidate.event.venue_name,
    location: candidate.event.location,
    description: candidate.event.description,
    website: candidate.event.website,
    website_link: candidate.event.website_link,
    poster: candidate.event.poster,
    display_image_url: attachEventImageFields(candidate.event).display_image_url,
    display_image_source: attachEventImageFields(candidate.event).display_image_source,
    is_approved: candidate.event.is_approved,
    region: candidate.event.region,
    source: candidate.event.source,
    source_label: candidate.event.source_label,
    artist_profile_id: candidate.event.artist_profile_id,
    venue_profile_id: candidate.event.venue_profile_id,
    venue_profile_display_name: candidate.event.venue_profile_display_name,
  } : null,
});

const eventArtistSearchText = (event) => (
  [event.artist_display, event.artist, event.title]
    .filter(Boolean)
    .join(' ')
);

const getArtistSuggestionsForImportEvents = async (db, events = []) => {
  const artists = await db('artists')
    .select('id', 'display_name', 'slug', 'home_region')
    .where({ profile_type: 'artist' })
    .whereNull('deleted_at')
    .limit(500);

  const suggestions = new Map();
  events.forEach((event, index) => {
    if (event.artist_profile_id) return;
    const searchText = eventArtistSearchText(event);
    if (!searchText) return;
    const matches = artists
      .map((artist) => ({
        id: artist.id,
        display_name: artist.display_name,
        slug: artist.slug,
        home_region: artist.home_region,
        score: jaccardSimilarity(searchText, artist.display_name),
      }))
      .filter((artist) => artist.score >= 0.55)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);
    if (matches.length) suggestions.set(index, matches);
  });
  return suggestions;
};

const shapeImportEventsForResponse = async (db, source, events = []) => {
  const duplicateCandidates = await findDuplicateCandidates(db, events);
  const artistSuggestions = await getArtistSuggestionsForImportEvents(db, events);
  return Promise.all(events.map(async (event, index) => {
    const shaped = await shapeImportEventForResponse(db, source, event);
    return {
      ...shaped,
      duplicate_candidates: (duplicateCandidates.get(index) || []).map(shapeDuplicateCandidate),
      artist_suggestions: artistSuggestions.get(index) || [],
    };
  }));
};

const parseOptionalProfileId = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
};

const cleanOptionalImportText = (value, maxLength = 500) => {
  const trimmed = String(value || '').trim();
  return trimmed ? trimmed.slice(0, maxLength) : null;
};

const hasDuplicateWarning = (event) => {
  return parseWarningsField(event.parse_warnings).some((warning) =>
    [
      'duplicate_existing_event',
      'duplicate_existing_import',
      'duplicate_in_batch',
      'duplicate_exact',
      'duplicate_likely',
      'duplicate_possible',
    ].includes(warning)
  );
};

const getDenverDateTimeParts = (value) => {
  if (!value) return {};
  const parsed = dayjs(value).tz('America/Denver');
  if (!parsed.isValid()) return {};
  return {
    date: parsed.format('YYYY-MM-DD'),
    start_time: parsed.format('HH:mm:ss'),
  };
};

const normalizeImportTime = (value) => {
  if (!value) return null;
  const trimmed = String(value).trim();
  const parsed = dayjs(trimmed, ['HH:mm:ss', 'HH:mm', 'h:mm A', 'h A'], true);
  if (!parsed.isValid()) return null;
  return parsed.format('HH:mm:ss');
};

const normalizeImportDate = (value) => {
  if (!value) return null;
  const parsed = dayjs(String(value).trim(), ['YYYY-MM-DD', 'M/D/YYYY', 'MM/DD/YYYY'], true);
  if (!parsed.isValid()) return null;
  return parsed.format('YYYY-MM-DD');
};

const generateUniqueEventSlug = async (trx, title, reservedSlugs) => {
  const baseSlug = slugify(title || 'untitled-event') || 'untitled-event';
  let candidate = baseSlug;
  let suffix = 1;

  while (reservedSlugs.has(candidate) || await trx('events').where({ slug: candidate }).first('id')) {
    candidate = `${baseSlug}-${suffix}`;
    suffix += 1;
  }

  reservedSlugs.add(candidate);
  return candidate;
};

const promoteImportBatch = ({ source, batchId, reviewerId = null, automatic = false }) =>
  knex.transaction(async (trx) => {
      const postgres = ['pg', 'postgresql'].includes(trx.client.config.client);
      if (postgres && source === 'moondog') {
        await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', ['agg:moondog-staging']);
      }
      const batch = await trx('import_batches')
        .where({ id: batchId, source })
        .forUpdate()
        .first();
      if (!batch) return { error: 'batch_not_found' };
      if (batch.status === 'completed') return { error: 'batch_already_completed' };
      if (automatic && (source !== 'moondog' || !batch.source_message_id || !batch.automation_publish_clean)) {
        return { error: 'batch_not_eligible_for_automatic_publication' };
      }

      const acceptedEvents = await trx('import_events')
        .where({
          batch_id: batchId,
          source,
          status: automatic ? 'pending' : 'accepted',
        })
        .whereNull('promoted_event_id')
        .orderBy('id')
        .forUpdate();

      const totalEvents = await trx('import_events')
        .where({ batch_id: batchId, source })
        .count('* as count')
        .first();
      const totalCount = Number(totalEvents?.count || 0);

      if (!acceptedEvents.length) {
        return { promoted_count: 0, skipped_count: totalCount, batch_id: batchId };
      }

      const sourceConfig = SOURCE_CONFIG[source] || {};
      const sourceOwnerUserId = await resolveSourceOwnerUserId(trx, source, batch);

      const normalizeTimeParts = (value) => {
        const parts = String(value).trim().split(':').map((part) => part.padStart(2, '0'));
        const hours = parseInt(parts[0], 10);
        const minutes = parseInt(parts[1] || '00', 10);
        const seconds = parseInt(parts[2] || '00', 10);
        return { hours, minutes, seconds };
      };

      const reservedSlugs = new Set();

      const addTwoHours = (timeValue) => {
        const { hours, minutes, seconds } = normalizeTimeParts(timeValue);
        const totalSeconds = (hours * 3600) + (minutes * 60) + seconds + (2 * 3600);
        const wrappedSeconds = totalSeconds % 86400;
        const finalHours = Math.floor(wrappedSeconds / 3600);
        const finalMinutes = Math.floor((wrappedSeconds % 3600) / 60);
        const finalSeconds = wrappedSeconds % 60;
        return [
          String(finalHours).padStart(2, '0'),
          String(finalMinutes).padStart(2, '0'),
          String(finalSeconds).padStart(2, '0'),
        ].join(':');
      };

      let promotedCount = 0;
      let duplicateSkippedCount = 0;
      const promotedEvents = [];
      const skippedEvents = [];

      const holdAutomatic = async (event, warning) => {
        await trx('import_events').where({ id: event.id }).update({
          parse_warnings: JSON.stringify(appendWarning(
            { ...event, parse_warnings: getImportWarnings(event) }, warning
          ).parse_warnings),
        });
      };

      for (const event of acceptedEvents) {
        if (automatic) {
          const now = new Date();
          const localDate = event.date instanceof Date ? event.date.toISOString().slice(0, 10) : String(event.date || '');
          const localTime = String(event.start_time || '');
          const dateTime = `${localDate} ${localTime}`;
          const parsedStart = dayjs(dateTime, 'YYYY-MM-DD HH:mm:ss', true).isValid()
            ? dayjs.tz(dateTime, 'YYYY-MM-DD HH:mm:ss', 'America/Denver').toDate() : null;
          const venueIsVerified = event.venue_profile_id && await trx('artists').select('id')
            .where({ id: event.venue_profile_id, profile_type: 'venue', is_approved: true })
            .whereNull('deleted_at').first();
          const readiness = evaluateImportEventReadiness(event);
          if (!readiness.ready || readiness.warnings.length || readiness.advisory.length ||
              !venueIsVerified || !/^[a-f0-9]{64}$/.test(event.fingerprint || '') ||
              !parsedStart || parsedStart <= now ||
              parsedStart.getTime() - now.getTime() > 15 * 24 * 60 * 60 * 1000 ||
              dayjs(parsedStart).tz('America/Denver').format('YYYY-MM-DD HH:mm:ss') !== dateTime) {
            if (!readiness.warnings.length) await holdAutomatic(event, 'automation_not_ready_to_publish');
            continue;
          }
          const competingStaged = await trx('import_events').select('id', 'title', 'artist_display', 'venue_profile_id', 'venue_name', 'date')
            .where({ source, date: event.date, venue_profile_id: event.venue_profile_id })
            .whereNot({ id: event.id }).whereIn('status', ['pending', 'accepted'])
            .whereNull('promoted_event_id');
          const originalIdentity = moondogEventIdentity({ ...event, date: localDate });
          if (competingStaged.some((row) => (
            moondogEventIdentity({ ...row, date: localDate }) === originalIdentity
          ))) {
            await holdAutomatic(event, 'automation_conflicting_staged_event');
            continue;
          }
        }
        if (batch.source_message_id && isAutomationCorrection(event)) {
          // The review note identifies the original public event or import row to edit instead.
          await trx('import_events').where({ id: event.id }).update({ status: 'pending' });
          continue;
        }
        // Use literal local date/time from the import record; no timezone conversion here.
        const fallbackTiming = getDenverDateTimeParts(event.start_at);
        const finalDate = event.date || fallbackTiming.date || null;
        if (!finalDate) {
          throw new Error(`Missing date for import_event ${event.id}`);
        }

        const finalStartTime = event.start_time || fallbackTiming.start_time || null;
        if (!finalStartTime) {
          throw new Error(`Missing start_time for import_event ${event.id}`);
        }

        // Default end_time to enforce completeness at promotion time.
        const finalEndTime = event.end_time || addTwoHours(finalStartTime);

        const venueProfile = await findVenueProfileByInput(trx, {
          venueProfileId: event.venue_profile_id,
          venueName: event.venue_name,
        });
        const venueProfileId = venueProfile?.id || null;
        const canonicalVenueName = venueProfile?.display_name || event.venue_name || null;
        const venueCityState = [venueProfile?.venue_city, venueProfile?.venue_state]
          .filter(Boolean)
          .join(', ');
        const finalLocation = event.location || canonicalVenueName || venueCityState || '';
        const finalAddress = event.address || venueProfile?.venue_address || '';
        const poster = resolveImportPoster({
          explicitPoster: event.poster,
          venueProfile,
          profileDefaultPoster: null,
          sourceDefaultPoster: sourceConfig.defaultPoster,
        });
        const artistProfileId = parseOptionalProfileId(event.artist_profile_id);

        const title = event.title || event.artist_display || 'Untitled Event';
        const slug = await generateUniqueEventSlug(trx, title, reservedSlugs);
        const sourceFingerprint = event.fingerprint || null;

        if (sourceFingerprint) {
          const existingEvent = await trx('events')
            .select('id')
            .where({ source, source_fingerprint: sourceFingerprint })
            .first();

          if (existingEvent) {
            duplicateSkippedCount += 1;
            if (automatic) {
              await holdAutomatic(event, 'automation_duplicate_existing_event');
              continue;
            }
            skippedEvents.push({
              title,
              venue_name: canonicalVenueName,
              location: finalLocation,
              date: finalDate,
              start_time: finalStartTime,
              reason: 'Duplicate existing event',
            });
            await trx('import_events')
              .where({ id: event.id })
              .update({
                status: 'rejected',
                promoted_event_id: existingEvent.id,
                parse_warnings: JSON.stringify([
                  ...parseWarningsField(event.parse_warnings),
                  'duplicate_existing_event',
                ]),
              });
            continue;
          }
        }

        const duplicateMatches = await trx('events as events')
          .leftJoin('artists as venue_profile', 'events.venue_profile_id', 'venue_profile.id')
          .select(
            'events.id',
            'events.title',
            'events.slug',
            'events.date',
            'events.start_time',
            'events.venue_name',
            'events.location',
            'events.region',
            'events.source',
            'events.source_label',
            'events.source_fingerprint',
            'events.venue_profile_id',
            'venue_profile.display_name as venue_profile_display_name'
          )
          .where('events.date', finalDate);

        const duplicateMatch = duplicateMatches
          .map((existing) => {
            if (automatic && moondogEventIdentity({ ...event, title, date: 'same-date' }) ===
                moondogEventIdentity({ ...existing, date: 'same-date' })) {
              return { level: 'exact', score: 1, reason: 'same_venue_date_title', event: existing };
            }
            const match = scorePotentialDuplicate(
              {
                ...event,
                title,
                venue_name: canonicalVenueName,
                venue_profile_display_name: venueProfile?.display_name || event.venue_profile_display_name || null,
                date: finalDate,
                start_time: finalStartTime,
                source_url: event.source_url || event.website_link || event.website || null,
                fingerprint: sourceFingerprint,
              },
              existing
            );
            return match ? { ...match, event: existing } : null;
          })
          .filter(Boolean)
          .sort((a, b) => b.score - a.score)
          .find((match) => automatic || match.level === 'exact' || match.level === 'likely');

        if (duplicateMatch?.event?.id) {
          duplicateSkippedCount += 1;
          if (automatic) {
            await holdAutomatic(event, 'automation_possible_duplicate');
            continue;
          }
          skippedEvents.push({
            title,
            venue_name: canonicalVenueName,
            location: finalLocation,
            date: finalDate,
            start_time: finalStartTime,
            reason: `Duplicate existing event (${duplicateMatch.reason})`,
          });
          await trx('import_events')
            .where({ id: event.id })
            .update({
              status: 'rejected',
              promoted_event_id: duplicateMatch.event.id,
              parse_warnings: JSON.stringify([
                ...parseWarningsField(event.parse_warnings),
                duplicateWarningForLevel(duplicateMatch.level),
              ]),
            });
          continue;
        }

        const rows = await trx('events')
          .insert({
            user_id: event.user_id || sourceOwnerUserId || null,
            title,
            description: event.description || '',
            location: finalLocation,
            address: finalAddress,
            date: finalDate,
            genre: event.genre || null,
            region: normalizeRegion(
              event.region,
              sourceConfig.defaultRegion || inferRegionFromText(event.city, event.location, event.address, event.venue_name)
            ),
            ticket_price: null,
            age_restriction: event.age_policy || null,
            website_link: event.website_link || null,
            is_approved: automatic,
            venue_name: canonicalVenueName,
            venue_profile_id: venueProfileId,
            artist_profile_id: artistProfileId,
            website: event.website || null,
            poster,
            start_time: finalStartTime,
            end_time: finalEndTime,
            slug,
            source,
            source_label: sourceConfig.label || null,
            source_fingerprint: sourceFingerprint,
            source_import_event_id: event.id,
          })
          .returning(['id', 'title', 'venue_name', 'location', 'date', 'start_time', 'region', 'slug']);

        const promotedEvent = Array.isArray(rows) ? rows[0] : rows;
        const promotedEventId = promotedEvent?.id || promotedEvent;
        promotedCount += 1;
        promotedEvents.push(
          promotedEvent && typeof promotedEvent === 'object'
            ? promotedEvent
            : {
                id: promotedEventId,
                title,
                venue_name: canonicalVenueName,
                location: finalLocation || null,
                date: finalDate,
                start_time: finalStartTime,
                region: normalizeRegion(
                  event.region,
                  sourceConfig.defaultRegion || inferRegionFromText(event.city, event.location, event.address, event.venue_name)
                ),
                slug,
              }
        );

        await trx('import_events')
          .where({ id: event.id })
          .update({
            promoted_event_id: promotedEventId,
            ...(automatic ? { status: 'accepted', automation_published_at: trx.fn.now() } : {}),
          });
      }

      const hasPendingReview = batch.source_message_id
        ? await trx('import_events').select('id')
          .where({ batch_id: batchId, source }).whereIn('status', ['pending', 'accepted'])
          .whereNull('promoted_event_id').first()
        : false;
      if (!hasPendingReview) {
        await trx('import_batches')
          .where({ id: batchId })
          .update({
            status: 'completed',
            completed_at: knex.fn.now(),
          });
      }

      return {
        promoted_count: promotedCount,
        skipped_count: totalCount - promotedCount,
        duplicate_skipped_count: duplicateSkippedCount,
        batch_id: batchId,
        notification_user_id: automatic ? null : sourceOwnerUserId || batch.created_by_user_id || reviewerId || null,
        batch: {
          id: batch.id,
          source: batch.source,
          source_name: batch.source_name,
          source_url: batch.source_url,
          created_by_user_id: batch.created_by_user_id,
        },
        source_label: sourceConfig.label || source,
        promoted_events: promotedEvents,
        skipped_events: skippedEvents,
      };
    });

const publishCleanMoondogBatch = async (batchId) => {
  if (process.env.MOONDOG_AUTOMATION_PUBLISH_ENABLED !== 'true') return { publishedCount: 0 };
  const summary = await promoteImportBatch({ source: 'moondog', batchId, automatic: true });
  return { publishedCount: summary.promoted_count || 0 };
};

// Move manually accepted rows to the normal review queue; this route never publishes.
importsRouter.post('/:source/:batchId/promote', requireAdmin, async (req, res) => {
  try {
    const { source } = req.params;
    const batchId = Number(req.params.batchId);
    if (!source || !Number.isInteger(batchId)) {
      return res.status(400).json({ message: 'Invalid source or batchId' });
    }
    const summary = await promoteImportBatch({ source, batchId, reviewerId: req.user?.id || null });
    if (summary.error === 'batch_not_found') {
      return res.status(404).json({ message: 'Import batch not found' });
    }
    if (summary.error === 'batch_already_completed') {
      return res.status(400).json({ message: 'Import batch already completed' });
    }

    if (summary.promoted_count > 0 && summary.notification_user_id) {
      try {
        const recipient = await knex('users')
          .select('email', 'first_name', 'last_name')
          .where({ id: summary.notification_user_id })
          .first();

        if (recipient?.email) {
          const submittedBy = [recipient.first_name, recipient.last_name].filter(Boolean).join(' ') || recipient.email;
          await sendImportBatchSummaryEmail({
            to: recipient.email,
            batch: summary.batch,
            sourceLabel: summary.source_label,
            promotedEvents: summary.promoted_events,
            skippedEvents: summary.skipped_events,
            submittedBy,
          });
        }
      } catch (mailErr) {
        console.error('Import batch summary e-mail failed:', mailErr);
      }
    }

    return res.json(summary);
  } catch (error) {
    console.error('Error promoting import batch:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
});

// Moderation endpoints for staged imports (no promotion to events here).
importsRouter.post('/:source/events/:eventId/accept', ensureAuth, async (req, res) => {
  try {
    const { source } = req.params;
    const eventId = Number(req.params.eventId);
    if (!source || !Number.isInteger(eventId)) {
      return res.status(400).json({ message: 'Invalid source or eventId' });
    }

    const updatedEvent = await knex.transaction(async (trx) => {
      const event = await trx('import_events')
        .where({ id: eventId, source })
        .first();

      if (!event) {
        return null;
      }

      const batch = await trx('import_batches')
        .where({ id: event.batch_id, source })
        .first();
      if (!canManageBatch(req, batch)) return { error: 'Forbidden', status: 403 };

      if (event.promoted_event_id) {
        return { error: 'Event has already been promoted' };
      }
      if (batch.source_message_id && isAutomationCorrection(event)) {
        return { error: 'Possible time correction: review and edit the original listing instead.' };
      }
      if (batch.source_message_id && evaluateImportEventReadiness(event).blocking.length) {
        return { error: 'Complete the required event information before accepting this row.' };
      }

      const rows = await trx('import_events')
        .where({ id: eventId })
        .update({
          status: 'accepted',
          accepted_by: req.user?.id || null,
          accepted_at: knex.fn.now(),
          rejected_by: null,
          rejected_at: null,
        })
        .returning('*');

      return rows[0];
    });

    if (!updatedEvent) {
      return res.status(404).json({ message: 'Import event not found' });
    }
    if (updatedEvent.error) {
      if (updatedEvent.status === 403) {
        return res.status(403).json({ message: updatedEvent.error });
      }
      return res.status(400).json({ message: updatedEvent.error });
    }

    return res.json(await shapeImportEventForResponse(knex, source, updatedEvent));
  } catch (error) {
    console.error('Error accepting import event:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
});

importsRouter.post('/:source/events/:eventId/reject', ensureAuth, async (req, res) => {
  try {
    const { source } = req.params;
    const eventId = Number(req.params.eventId);
    if (!source || !Number.isInteger(eventId)) {
      return res.status(400).json({ message: 'Invalid source or eventId' });
    }

    const updatedEvent = await knex.transaction(async (trx) => {
      const event = await trx('import_events')
        .where({ id: eventId, source })
        .first();

      if (!event) {
        return null;
      }

      const batch = await trx('import_batches')
        .where({ id: event.batch_id, source })
        .first();
      if (!canManageBatch(req, batch)) return { error: 'Forbidden', status: 403 };

      if (event.promoted_event_id) {
        return { error: 'Event has already been promoted' };
      }

      const rows = await trx('import_events')
        .where({ id: eventId })
        .update({
          status: 'rejected',
          accepted_by: null,
          accepted_at: null,
          rejected_by: req.user?.id || null,
          rejected_at: knex.fn.now(),
        })
        .returning('*');

      return rows[0];
    });

    if (!updatedEvent) {
      return res.status(404).json({ message: 'Import event not found' });
    }
    if (updatedEvent.error) {
      if (updatedEvent.status === 403) {
        return res.status(403).json({ message: updatedEvent.error });
      }
      return res.status(400).json({ message: updatedEvent.error });
    }

    return res.json(await shapeImportEventForResponse(knex, source, updatedEvent));
  } catch (error) {
    console.error('Error rejecting import event:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
});

importsRouter.post('/:source/:batchId/events/bulk', ensureAuth, async (req, res) => {
  try {
    const { source } = req.params;
    const batchId = Number(req.params.batchId);
    const {
      action,
      eventIds,
      allowWarnings = false,
      confirm = false,
      edits = {},
    } = req.body || {};
    const selectedIds = selectedImportIds(eventIds);

    if (!source || !Number.isInteger(batchId)) {
      return res.status(400).json({ message: 'Invalid source or batchId' });
    }

    const supportedActions = [
      'accept_clean_pending',
      'reject_duplicate_pending',
      'reject_all_pending',
      'accept_selected',
      'reject_selected',
      'delete_selected',
      'clear_broken_posters',
      'replace_poster',
      'apply_edits',
    ];
    if (!supportedActions.includes(action)) {
      return res.status(400).json({ message: 'Unsupported bulk import action.' });
    }
    if (['accept_selected', 'reject_selected', 'delete_selected', 'clear_broken_posters', 'replace_poster', 'apply_edits'].includes(action) && !selectedIds.length) {
      return res.status(400).json({ message: 'Select at least one import row.' });
    }

    const result = await knex.transaction(async (trx) => {
      const batch = await trx('import_batches')
        .where({ id: batchId, source })
        .first();

      if (!batch) return { error: 'batch_not_found' };
      if (!canManageBatch(req, batch)) return { error: 'forbidden' };
      if (batch.status === 'completed') return { error: 'batch_already_completed' };

      const baseQuery = trx('import_events')
        .where({ batch_id: batchId, source })
        .whereNull('promoted_event_id');

      if (selectedIds.length) baseQuery.whereIn('id', selectedIds);
      if (!['delete_selected', 'apply_edits', 'clear_broken_posters', 'replace_poster'].includes(action)) {
        baseQuery.where({ status: 'pending' });
      }

      const importEvents = await baseQuery.orderBy('id').forUpdate();
      const duplicateCandidates = await findDuplicateCandidates(trx, importEvents);

      const selectedEvents = importEvents.filter((event, index) => {
        const isDuplicate = hasDuplicateWarning(event);
        const hasComputedDuplicate = (duplicateCandidates.get(index) || []).length > 0;
        if (action === 'accept_clean_pending') {
          if (batch.source_message_id) {
            const readiness = evaluateImportEventReadiness(event);
            return readiness.ready && !readiness.advisory.length && !hasComputedDuplicate;
          }
          return !isDuplicate;
        }
        if (action === 'reject_duplicate_pending') return isDuplicate;
        if (action === 'accept_selected') {
          if (batch.source_message_id && hasAutomationWarning(event)) return false;
          const readiness = evaluateImportEventReadiness(event);
          if (readiness.blocking.length) return false;
          if (!allowWarnings && (readiness.advisory.length || isDuplicate || hasComputedDuplicate)) return false;
          return true;
        }
        if (['reject_selected', 'delete_selected', 'clear_broken_posters', 'replace_poster', 'apply_edits'].includes(action)) {
          return true;
        }
        return true;
      });

      if (!selectedEvents.length) {
        return {
          updatedCount: 0,
          deletedCount: 0,
          events: [],
          skipped: importEvents.map((event, index) => ({
            id: event.id,
            reason: action === 'accept_selected'
              ? 'not_ready_or_needs_warning_confirmation'
              : (duplicateCandidates.get(index) || []).length ? 'duplicate_candidate' : 'not_selected',
            readiness: evaluateImportEventReadiness(event),
          })),
        };
      }

      const ids = selectedEvents.map((event) => event.id);

      if (action === 'delete_selected') {
        if (!confirm) return { error: 'confirm_required' };
        await trx('import_events')
          .where({ batch_id: batchId, source })
          .whereIn('id', ids)
          .whereNull('promoted_event_id')
          .delete();
        return { updatedCount: 0, deletedCount: ids.length, events: [], deletedIds: ids };
      }

      if (action === 'clear_broken_posters') {
        const brokenPosterIds = selectedEvents
          .filter((event) => event.poster && !isUsableImageValue(event.poster, { allowDefault: true }))
          .map((event) => event.id);
        if (!brokenPosterIds.length) return { updatedCount: 0, deletedCount: 0, events: [] };
        const updatedEvents = await trx('import_events')
          .where({ batch_id: batchId, source })
          .whereIn('id', brokenPosterIds)
          .update({ poster: null })
          .returning('*');
        return { updatedCount: updatedEvents.length, deletedCount: 0, events: updatedEvents };
      }

      if (action === 'replace_poster') {
        const poster = cleanPosterInput(edits.poster);
        if (!poster) return { error: 'invalid_poster' };
        const updatedEvents = await trx('import_events')
          .where({ batch_id: batchId, source })
          .whereIn('id', ids)
          .update({ poster })
          .returning('*');
        return { updatedCount: updatedEvents.length, deletedCount: 0, events: updatedEvents };
      }

      if (action === 'apply_edits') {
        const updatePayload = {};
        if (edits.venue_name !== undefined) updatePayload.venue_name = cleanOptionalImportText(edits.venue_name, 255);
        if (edits.region !== undefined) updatePayload.region = normalizeRegion(edits.region) || DEFAULT_REGION;
        if (edits.age_policy !== undefined) updatePayload.age_policy = cleanOptionalImportText(edits.age_policy, 120);
        if (edits.website !== undefined) updatePayload.website = cleanOptionalImportText(edits.website, 255);
        if (edits.website_link !== undefined) updatePayload.website_link = cleanOptionalImportText(edits.website_link, 255);
        if (edits.genre !== undefined) updatePayload.genre = cleanOptionalImportText(edits.genre, 255);
        if (edits.artist_profile_id !== undefined) updatePayload.artist_profile_id = parseOptionalProfileId(edits.artist_profile_id);
        if (edits.venue_profile_id !== undefined) updatePayload.venue_profile_id = parseOptionalProfileId(edits.venue_profile_id);
        if (edits.poster !== undefined) updatePayload.poster = cleanPosterInput(edits.poster);
        if (edits.clear_poster === true) updatePayload.poster = null;

        const payloadKeys = Object.keys(updatePayload);
        if (!payloadKeys.length) return { error: 'empty_edits' };
        if (batch.automation_publish_clean) {
          const events = await Promise.all(selectedEvents.map(async (event) => {
            const [updated] = await trx('import_events').where({ id: event.id })
              .whereNull('promoted_event_id').update({
                ...updatePayload,
                parse_warnings: JSON.stringify(appendWarning(
                  { ...event, parse_warnings: getImportWarnings(event) }, 'automation_manually_edited'
                ).parse_warnings),
              }).returning('*');
            return updated;
          }));
          return { updatedCount: events.filter(Boolean).length, deletedCount: 0, events: events.filter(Boolean) };
        }

        const updatedEvents = await trx('import_events')
          .where({ batch_id: batchId, source })
          .whereIn('id', ids)
          .whereNull('promoted_event_id')
          .update(updatePayload)
          .returning('*');
        return { updatedCount: updatedEvents.length, deletedCount: 0, events: updatedEvents };
      }

      const nextStatus = ['accept_clean_pending', 'accept_selected'].includes(action) ? 'accepted' : 'rejected';
      const updatePayload = nextStatus === 'accepted'
        ? {
            status: nextStatus,
            accepted_by: req.user?.id || null,
            accepted_at: trx.fn.now(),
            rejected_by: null,
            rejected_at: null,
          }
        : {
            status: nextStatus,
            accepted_by: null,
            accepted_at: null,
            rejected_by: req.user?.id || null,
            rejected_at: trx.fn.now(),
          };

      const updatedEvents = await trx('import_events')
        .whereIn('id', ids)
        .update(updatePayload)
        .returning('*');

      return {
        updatedCount: updatedEvents.length,
        deletedCount: 0,
        events: updatedEvents,
        skipped: importEvents
          .filter((event) => !ids.includes(event.id))
          .map((event) => ({ id: event.id, readiness: evaluateImportEventReadiness(event) })),
      };
    });

    if (result.error === 'batch_not_found') {
      return res.status(404).json({ message: 'Import batch not found' });
    }
    if (result.error === 'forbidden') {
      return res.status(403).json({ message: 'Forbidden' });
    }
    if (result.error === 'batch_already_completed') {
      return res.status(400).json({ message: 'Import batch already completed' });
    }
    if (result.error === 'confirm_required') {
      return res.status(400).json({ message: 'Confirm destructive bulk delete before continuing.' });
    }
    if (result.error === 'invalid_poster') {
      return res.status(400).json({ message: 'Use a valid poster image URL.' });
    }
    if (result.error === 'empty_edits') {
      return res.status(400).json({ message: 'Add at least one shared field before applying bulk edits.' });
    }

    return res.json({
      updatedCount: result.updatedCount || 0,
      deletedCount: result.deletedCount || 0,
      deletedIds: result.deletedIds || [],
      skipped: result.skipped || [],
      events: await shapeImportEventsForResponse(knex, source, result.events),
    });
  } catch (error) {
    console.error('Error bulk updating import events:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
});

importsRouter.patch('/:source/:batchId/events/:eventId', ensureAuth, async (req, res) => {
  try {
    const { source } = req.params;
    const batchId = Number(req.params.batchId);
    const eventId = Number(req.params.eventId);

    if (!source || !Number.isInteger(batchId) || !Number.isInteger(eventId)) {
      return res.status(400).json({ message: 'Invalid source, batchId, or eventId' });
    }

    const {
      date,
      time,
      start_time,
      venue,
      venue_name,
      artist_display,
      artist_profile_id,
      venue_profile_id,
      age_policy,
      title,
      description,
      website,
      website_link,
      poster,
      genre,
      region,
    } = req.body || {};

    const updatePayload = {};
    const nextDate = normalizeImportDate(date);
    const nextStartTime = normalizeImportTime(time || start_time);
    const nextVenueName = venue_name ?? venue;

    if (date !== undefined) {
      if (!nextDate) return res.status(400).json({ message: 'Use date format YYYY-MM-DD.' });
      updatePayload.date = nextDate;
    }

    if (time !== undefined || start_time !== undefined) {
      if (!nextStartTime) return res.status(400).json({ message: 'Use time format HH:MM or h:mm AM.' });
      updatePayload.start_time = nextStartTime;
    }

    if (nextVenueName !== undefined) updatePayload.venue_name = String(nextVenueName).trim();
    if (artist_display !== undefined) updatePayload.artist_display = String(artist_display).trim();
    if (title !== undefined) updatePayload.title = String(title).trim();
    if (description !== undefined) updatePayload.description = cleanOptionalImportText(description, 3000);
    if (website !== undefined) updatePayload.website = cleanOptionalImportText(website, 255);
    if (website_link !== undefined) updatePayload.website_link = cleanOptionalImportText(website_link, 255);
    if (poster !== undefined) updatePayload.poster = cleanPosterInput(poster);
    if (genre !== undefined) updatePayload.genre = cleanOptionalImportText(genre, 255);
    if (age_policy !== undefined) updatePayload.age_policy = cleanOptionalImportText(age_policy, 120);
    if (region !== undefined) updatePayload.region = normalizeRegion(region, DEFAULT_REGION);

    const nextArtistProfileId = parseOptionalProfileId(artist_profile_id);
    const nextVenueProfileId = parseOptionalProfileId(venue_profile_id);

    if (artist_profile_id !== undefined) updatePayload.artist_profile_id = nextArtistProfileId;
    if (venue_profile_id !== undefined) updatePayload.venue_profile_id = nextVenueProfileId;

    const updatedEvent = await knex.transaction(async (trx) => {
      const event = await trx('import_events')
        .where({ id: eventId, batch_id: batchId, source })
        .forUpdate()
        .first();

      if (!event) return null;
      const batch = await trx('import_batches')
        .where({ id: batchId, source })
        .first();
      if (!canManageBatch(req, batch)) return { error: 'Forbidden', status: 403 };
      if (event.promoted_event_id) return { error: 'Event has already been promoted' };
      if (!Object.keys(updatePayload).length) return event;
      if (batch.automation_publish_clean) {
        updatePayload.parse_warnings = JSON.stringify(appendWarning(
          { ...event, parse_warnings: getImportWarnings(event) }, 'automation_manually_edited'
        ).parse_warnings);
      }

      if (nextArtistProfileId) {
        const artistProfile = await trx('artists')
          .select('id', 'user_id')
          .where({ id: nextArtistProfileId, profile_type: 'artist' })
          .whereNull('deleted_at')
          .first();
        if (!artistProfile) return { error: 'Invalid artist profile' };
        if (!req.user?.is_admin && artistProfile.user_id !== req.user?.id) {
          return { error: 'Forbidden', status: 403 };
        }
      }

      if (nextVenueProfileId) {
        const venueProfile = await trx('artists')
          .select('id', 'user_id')
          .where({ id: nextVenueProfileId, profile_type: 'venue' })
          .whereNull('deleted_at')
          .first();
        if (!venueProfile) return { error: 'Invalid venue profile' };
        if (!req.user?.is_admin && venueProfile.user_id !== req.user?.id) {
          return { error: 'Forbidden', status: 403 };
        }
      }

      const rows = await trx('import_events')
        .where({ id: eventId })
        .update(updatePayload)
        .returning('*');

      return rows[0];
    });

    if (!updatedEvent) {
      return res.status(404).json({ message: 'Import event not found' });
    }
    if (updatedEvent.error) {
      if (updatedEvent.status === 403) {
        return res.status(403).json({ message: updatedEvent.error });
      }
      return res.status(400).json({ message: updatedEvent.error });
    }

    return res.json(await shapeImportEventForResponse(knex, source, updatedEvent));
  } catch (error) {
    console.error('Error updating import event:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
});

importsRouter.get('/:source/:batchId', ensureAuth, async (req, res) => {
  try {
    const { source } = req.params;
    const batchId = Number(req.params.batchId);
    if (!SOURCE_CONFIG[source] || !Number.isInteger(batchId)) {
      return res.status(400).json({ message: 'Invalid source or batchId' });
    }

    const batch = await knex('import_batches')
      .where({ id: batchId, source })
      .first();
    if (!batch) {
      return res.status(404).json({ message: 'Import batch not found' });
    }
    if (!canManageBatch(req, batch)) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    const events = await knex('import_events')
      .where({ batch_id: batchId, source })
      .orderBy('id');

    return res.json({
      batch,
      canPromote: Boolean(req.user?.is_admin),
      automationReviewLines: parseWarningsField(batch.automation_review_lines),
      events: await shapeImportEventsForResponse(knex, source, events),
    });
  } catch (error) {
    console.error('Error loading import batch:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
});

module.exports = importsRouter;
