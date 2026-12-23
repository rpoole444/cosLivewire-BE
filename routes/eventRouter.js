const express = require('express');
const knex = require('../db/knex');
const multer = require('multer');
const multerS3 = require('multer-s3');
const { randomUUID } = require('crypto');
const { S3Client } = require('@aws-sdk/client-s3');
const { fromEnv } = require('@aws-sdk/credential-provider-env');
const {
  sendEventReceiptEmail,
  sendEventApprovedEmail,
  sendEventRejectedEmail,
  sendEventSubmissionDigestEmail,
  sendClaimSubmittedEmail,
  sendClaimReviewedEmail,
} = require("../models/mailer");
const { findUserById } = require("../models/User");   // add this line
const { DeleteObjectCommand } = require('@aws-sdk/client-s3');
const slugify = require("../utils/slugify")
const generateUniqueSlug = require('../utils/generateUniqueSlug');
const isAdmin = require('../utils/isAdmin');
const { hasProAccess } = require('../utils/access');
const { normalizeRegion } = require('../utils/regions');
const { findVenueProfileIdByInput } = require('../utils/venueProfiles');
const { imageFileFilter, safeFileName } = require('../utils/uploadPolicy');
const { ensureAuth } = require('../middleware/auth');
const {
  canEditEvent,
  eventResponseForUser,
  isApprovedEvent,
} = require('../utils/eventAccess');

const {
  deleteEvent,
  findEventById,
  createEvent,
  createRecurringEvents,
  getAllEvents,
  getEventsForReview,
  updateEventStatus,
  updateEvent,
  findBySlug
} = require('../models/Event');

// AWS S3 setup
const s3 = new S3Client({
  credentials: fromEnv(),
  region: process.env.AWS_REGION,
});

const upload = multer({
  limits: { fileSize: 12 * 1024 * 1024, files: 200 },
  fileFilter: imageFileFilter,
  storage: multerS3({
    s3,
    bucket: process.env.AWS_S3_BUCKET_NAME,
    contentType: multerS3.AUTO_CONTENT_TYPE,
    metadata: (req, file, cb) => cb(null, { fieldName: file.fieldname }),
    key: (req, file, cb) => cb(null, `events/${randomUUID()}-${safeFileName(file.originalname)}`),
  }),
});

const eventRouter = express.Router();

const canDeleteEvent = (event, user) => {
  if (!event || !user) return false;
  return canEditEvent(event, user);
};

const isGenericImportedPoster = (event) => {
  return Boolean(event?.source && event?.poster);
};

/**
 * Submit event (single or recurring)
 */
eventRouter.post('/submit', ensureAuth, upload.single('poster'), async (req, res) => {
  try {
    const {
      title,
      description,
      location,
      address,
      date,
      genre,
      age_restriction,
      website_link,
      venue_name,
      venue_profile_id,
      website,
      region,
      start_time,
      end_time,
      recurrenceDates,
      slug: providedSlug,
    } = req.body;

    // poster URL (or null)
    const posterUrl = req.file ? req.file.location : null;

    // 💵 normalise ticket price
    let { ticket_price } = req.body;
    if (typeof ticket_price === 'string') {
      ticket_price = parseFloat(ticket_price.replace(/[^\d.]/g, ''));
    }
    if (isNaN(ticket_price)) ticket_price = null;
    const slug = providedSlug || await generateUniqueSlug(title);
    const resolvedVenueProfileId = await findVenueProfileIdByInput(knex, {
      venueProfileId: venue_profile_id,
      venueName: venue_name,
    });

    const baseEventData = {
      user_id: req.user.id,
      title,
      description,
      location,
      address,
      genre,
      ticket_price,
      age_restriction,
      website_link,
      venue_name,
      venue_profile_id: resolvedVenueProfileId,
      website,
      region: normalizeRegion(region),
      start_time,
      end_time,
      slug,
      poster: posterUrl,
    };

    // ---------- insert ----------
    let insertedEvents;
    if (recurrenceDates) {
      const parsed = JSON.parse(recurrenceDates);
      insertedEvents = await createRecurringEvents(baseEventData, parsed);
    } else {
      insertedEvents = await createEvent({ ...baseEventData, date });
    }

    // ---------- e‑mail receipt ----------
    try {
      const firstEvent  = Array.isArray(insertedEvents) ? insertedEvents[0] : insertedEvents;
      await sendEventReceiptEmail(firstEvent, req.user.email);
    } catch (mailErr) {
      console.error('Receipt e‑mail failed:', mailErr);
      // do NOT return 500 – the event is saved; just log
    }

    res.status(201).json({
      events: Array.isArray(insertedEvents) ? insertedEvents : [insertedEvents],
      message: 'Event(s) submitted successfully.',
    });
  } catch (error) {
    console.error('Error submitting event(s):', error);
    res.status(500).json({ message: 'Internal server error.' });
  }
});

/**
 * Submit multiple events in a single request
 */
const requireMultipleEventAccess = async (req, res, next) => {
  try {
    const canSubmitMultiple = await hasProAccess(req.user.id);
    if (!canSubmitMultiple) {
      return res.status(403).json({ message: 'Artist profile access required for multiple event submission.' });
    }
    return next();
  } catch (error) {
    return next(error);
  }
};

eventRouter.post('/submit-multiple', ensureAuth, requireMultipleEventAccess, upload.array('posters', 200), async (req, res) => {
  try {
    const eventsPayload = req.body.events ? JSON.parse(req.body.events) : [];
    const files = req.files || [];

    if (!Array.isArray(eventsPayload) || eventsPayload.length === 0) {
      return res.status(400).json({ message: 'No events provided' });
    }

    const insertedAll = [];
    for (let i = 0; i < eventsPayload.length; i++) {
      const event = eventsPayload[i];
      const posterFile = files[i];

      let {
        title,
        description,
        location,
        address,
        date,
        genre,
        age_restriction,
        website_link,
        venue_name,
        venue_profile_id,
        website,
        region,
        start_time,
        end_time,
        ticket_price,
        recurrenceDates,
        slug: providedSlug,
      } = event;

      const posterUrl = posterFile ? posterFile.location : null;

      if (typeof ticket_price === 'string') {
        ticket_price = parseFloat(ticket_price.replace(/[^\d.]/g, ''));
      }
      if (isNaN(ticket_price)) ticket_price = null;

      const slug = providedSlug || await generateUniqueSlug(title);
      const resolvedVenueProfileId = await findVenueProfileIdByInput(knex, {
        venueProfileId: venue_profile_id,
        venueName: venue_name,
      });

      const baseEventData = {
        user_id: req.user.id,
        title,
        description,
        location,
        address,
        genre,
        ticket_price,
        age_restriction,
        website_link,
        venue_name,
        venue_profile_id: resolvedVenueProfileId,
        website,
        region: normalizeRegion(region),
        start_time,
        end_time,
        slug,
        poster: posterUrl,
      };

      let insertedEvents;
      if (recurrenceDates) {
        const parsed = Array.isArray(recurrenceDates)
          ? recurrenceDates
          : JSON.parse(recurrenceDates);
        insertedEvents = await createRecurringEvents(baseEventData, parsed);
      } else {
        insertedEvents = await createEvent({ ...baseEventData, date });
      }

      insertedAll.push(
        ...(Array.isArray(insertedEvents) ? insertedEvents : [insertedEvents])
      );
    }

    try {
      if (insertedAll.length) {
        await sendEventSubmissionDigestEmail({
          to: req.user.email,
          events: insertedAll,
          user: req.user,
        });
      }
    } catch (mailErr) {
      console.error('Receipt e‑mail failed:', mailErr);
    }

    res.status(201).json({
      events: insertedAll,
      message: 'Event(s) submitted successfully.',
    });
  } catch (error) {
    console.error('Error submitting event(s):', error);
    res.status(500).json({ message: 'Internal server error.' });
  }
});


/**
 * Fetch events pending review
 */
eventRouter.get('/review', isAdmin, async (req, res) => {
  try {
    const events = await getEventsForReview();
    res.json(events);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Internal server error.' });
  }
});

eventRouter.put('/review/bulk', isAdmin, async (req, res) => {
  try {
    const rawIds = Array.isArray(req.body?.eventIds) ? req.body.eventIds : [];
    const eventIds = [...new Set(rawIds.map((id) => Number(id)).filter(Number.isInteger))];
    const { isApproved } = req.body || {};

    if (!eventIds.length) {
      return res.status(400).json({ message: 'Select at least one event.' });
    }
    if (typeof isApproved !== 'boolean') {
      return res.status(400).json({ message: 'Approval status is required.' });
    }
    if (!isApproved) {
      return res.status(400).json({ message: 'Bulk rejection uses the existing delete/reject flow.' });
    }

    const updatedEvents = await knex('events')
      .whereIn('id', eventIds)
      .where({ is_approved: false })
      .update({ is_approved: true })
      .returning('*');

    const updatedIds = new Set(updatedEvents.map((event) => Number(event.id)));

    const ownerIds = [
      ...new Set(
        updatedEvents
          .filter((event) => !event.source_import_event_id && event.user_id)
          .map((event) => Number(event.user_id))
          .filter(Number.isInteger)
      ),
    ];
    const ownersById = new Map();
    if (ownerIds.length) {
      const owners = await knex('users')
        .select('id', 'email')
        .whereIn('id', ownerIds);
      owners.forEach((owner) => ownersById.set(Number(owner.id), owner));
    }

    for (const event of updatedEvents) {
      if (event.source_import_event_id) continue;
      const owner = ownersById.get(Number(event.user_id));
      if (!owner?.email) continue;
      try {
        await sendEventApprovedEmail(event, owner.email);
      } catch (mailErr) {
        console.error('Bulk approval e-mail failed:', mailErr);
      }
    }

    return res.json({
      updatedCount: updatedEvents.length,
      updatedIds: [...updatedIds],
      skippedIds: eventIds.filter((id) => !updatedIds.has(Number(id))),
      events: updatedEvents,
      message: `Approved ${updatedEvents.length} event(s).`,
    });
  } catch (error) {
    console.error('Error bulk approving events:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
});

/**
 * Update event status (approve/deny)
 */
eventRouter.put('/review/:eventId', isAdmin, async (req, res) => {
  try {
    const eventId = Number(req.params.eventId);
    const { isApproved, admin_notes: adminNotes } = req.body || {};
    if (!Number.isSafeInteger(eventId) || eventId <= 0 || typeof isApproved !== 'boolean') {
      return res.status(400).json({ message: 'A valid event and approval status are required.' });
    }

    const transition = await updateEventStatus(eventId, isApproved);
    if (!transition) return res.status(404).json({ message: 'Event not found.' });
    const updatedEvent = transition.event;
    if (!transition.changed) {
      return res.json({ event: updatedEvent, changed: false, message: 'Event status already set.' });
    }

    // ---------- e-mail notifications ----------
    if (isApproved && !updatedEvent.source_import_event_id) {
      try {
        const owner = await findUserById(updatedEvent.user_id);
        if (owner?.email) {
          await sendEventApprovedEmail(updatedEvent, owner.email);
        }
      } catch (mailErr) {
        console.error('Approval e‑mail failed:', mailErr);
        // keep going – approval itself succeeded
      }
    }
    if (!isApproved) {
      try {
        const owner = await findUserById(updatedEvent.user_id);
        if (owner?.email) {
          await sendEventRejectedEmail({ to: owner.email, event: updatedEvent, adminNotes });
        }
      } catch (mailErr) {
        console.error('Rejection e-mail failed:', mailErr);
      }
    }

    res.json({ event: updatedEvent, changed: true, message: 'Event status updated successfully.' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Internal server error.' });
  }
});

eventRouter.get('/admin/summary', isAdmin, async (req, res) => {
  try {
    const [
      pendingEvents,
      pendingProfiles,
      pendingProfileClaims,
      pendingClaims,
      recentApprovedEvents,
      recentImports,
    ] = await Promise.all([
      knex('events').where({ is_approved: false }).count({ count: '*' }).first(),
      knex('artists').where({ is_approved: false }).whereNull('deleted_at').count({ count: '*' }).first(),
      knex('profile_claim_requests').where({ status: 'pending' }).count({ count: '*' }).first(),
      knex('event_claim_requests').where({ status: 'pending' }).count({ count: '*' }).first(),
      knex('events')
        .select('id', 'title', 'slug', 'date', 'start_time', 'venue_name', 'region', 'updated_at', 'source_label')
        .where({ is_approved: true })
        .orderBy('updated_at', 'desc')
        .limit(6),
      knex('import_batches as ib')
        .leftJoin('import_events as ie', 'ie.batch_id', 'ib.id')
        .select(
          'ib.id',
          'ib.source',
          'ib.status',
          'ib.created_at',
          'ib.completed_at',
          knex.raw('COUNT(ie.id)::int as event_count'),
          knex.raw("COUNT(*) FILTER (WHERE ie.status = 'pending')::int as pending_count"),
          knex.raw("COUNT(*) FILTER (WHERE ie.status = 'accepted')::int as accepted_count"),
          knex.raw("COUNT(*) FILTER (WHERE ie.status = 'rejected')::int as rejected_count")
        )
        .groupBy('ib.id')
        .orderBy('ib.created_at', 'desc')
        .limit(6),
    ]);

    const toNumber = (row) => Number(row?.count || 0);

    return res.json({
      counts: {
        pending_events: toNumber(pendingEvents),
        pending_profiles: toNumber(pendingProfiles) + toNumber(pendingProfileClaims),
        pending_claims: toNumber(pendingClaims),
      },
      recent_approved_events: recentApprovedEvents,
      recent_imports: recentImports,
      quick_links: [
        { label: 'Public calendar', href: '/' },
        { label: 'Artist directory', href: '/artists' },
        { label: 'Venue directory', href: '/venues/colorado-springs' },
        { label: 'Data quality', href: '/admin/data-quality' },
        { label: 'Import Moondog', href: '/admin/import' },
        { label: 'Weekly promoter packet', href: '/admin/promoter-packet' },
      ],
    });
  } catch (error) {
    console.error('Error loading admin summary:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
});

eventRouter.get('/claims/review', isAdmin, async (req, res) => {
  try {
    const claims = await knex('event_claim_requests as ecr')
      .join('events as e', 'ecr.event_id', 'e.id')
      .join('artists as a', 'ecr.artist_profile_id', 'a.id')
      .join('users as u', 'ecr.requested_by_user_id', 'u.id')
      .leftJoin('artists as existing_artist', 'e.artist_profile_id', 'existing_artist.id')
      .select(
        'ecr.*',
        'ecr.claim_type',
        'e.title as event_title',
        'e.slug as event_slug',
        'e.date as event_date',
        'e.start_time as event_start_time',
        'e.venue_name as event_venue_name',
        'e.source as event_source',
        'e.source_label as event_source_label',
        'e.poster as event_poster',
        'e.artist_profile_id as current_artist_profile_id',
        'a.display_name as artist_display_name',
        'a.display_name as profile_display_name',
        'a.slug as artist_slug',
        'a.slug as profile_slug',
        'a.profile_type as artist_profile_type',
        'a.profile_type as profile_type',
        'u.first_name as requester_first_name',
        'u.last_name as requester_last_name',
        'u.email as requester_email',
        'existing_artist.display_name as current_artist_display_name'
      )
      .where('ecr.status', 'pending')
      .orderBy('ecr.created_at', 'asc');

    return res.json(claims);
  } catch (error) {
    console.error('Error loading event claim requests:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
});

eventRouter.put('/claims/:claimId/review', isAdmin, async (req, res) => {
  try {
    const { claimId } = req.params;
    const approve = req.body?.approve === true;
    const adminNotes = req.body?.admin_notes || null;

    const claim = await knex('event_claim_requests')
      .where({ id: claimId })
      .first();

    if (!claim) return res.status(404).json({ message: 'Claim request not found.' });
    if (claim.status !== 'pending') {
      return res.status(400).json({ message: 'This claim request has already been reviewed.' });
    }

    const result = await knex.transaction(async (trx) => {
      const event = await trx('events')
        .where({ id: claim.event_id })
        .first();

      if (!event) throw new Error('event_missing');

      const claimType = claim.claim_type === 'venue' ? 'venue' : 'artist';
      if (
        approve &&
        claimType === 'artist' &&
        event.artist_profile_id &&
        Number(event.artist_profile_id) !== Number(claim.artist_profile_id)
      ) {
        throw new Error('event_already_claimed');
      }
      if (
        approve &&
        claimType === 'venue' &&
        event.venue_profile_id &&
        Number(event.venue_profile_id) !== Number(claim.artist_profile_id)
      ) {
        throw new Error('venue_already_claimed');
      }

      const status = approve ? 'approved' : 'rejected';
      const [reviewedClaim] = await trx('event_claim_requests')
        .where({ id: claim.id })
        .update({
          status,
          reviewed_by_user_id: req.user.id,
          reviewed_at: trx.fn.now(),
          admin_notes: adminNotes,
          updated_at: trx.fn.now(),
        })
        .returning('*');

      let updatedEvent = event;
      if (approve) {
        const eventUpdate = claimType === 'venue'
          ? {
              venue_profile_id: claim.artist_profile_id,
              claimed_by_user_id: claim.requested_by_user_id,
              claimed_at: trx.fn.now(),
              last_edited_by_user_id: req.user.id,
              updated_at: trx.fn.now(),
            }
          : {
              artist_profile_id: claim.artist_profile_id,
              claimed_by_user_id: claim.requested_by_user_id,
              claimed_at: trx.fn.now(),
              last_edited_by_user_id: req.user.id,
              updated_at: trx.fn.now(),
            };

        [updatedEvent] = await trx('events')
          .where({ id: claim.event_id })
          .update(eventUpdate)
          .returning('*');

        await trx('event_claim_requests')
          .where({ event_id: claim.event_id, status: 'pending' })
          .where({ claim_type: claimType })
          .whereNot({ id: claim.id })
          .update({
            status: 'rejected',
            reviewed_by_user_id: req.user.id,
            reviewed_at: trx.fn.now(),
            admin_notes: claimType === 'venue'
              ? 'Another venue claim was approved for this event.'
              : 'Another artist claim was approved for this event.',
            updated_at: trx.fn.now(),
          });
      }

      return { claim: reviewedClaim, event: updatedEvent };
    });

    try {
      const [requester, artist] = await Promise.all([
        findUserById(result.claim.requested_by_user_id),
        knex('artists').where({ id: result.claim.artist_profile_id }).first(),
      ]);
      if (requester?.email) {
        await sendClaimReviewedEmail({
          to: requester.email,
          claim: result.claim,
          event: result.event,
          artist,
          approved: approve,
          adminNotes,
        });
      }
    } catch (mailErr) {
      console.error('Claim review e-mail failed:', mailErr);
    }

    return res.json({
      ...result,
      message: approve
        ? `Claim approved. The ${result.claim.claim_type === 'venue' ? 'venue' : 'artist'} can now edit this event.`
        : 'Claim rejected.',
    });
  } catch (error) {
    if (error.message === 'event_missing') {
      return res.status(404).json({ message: 'Event not found.' });
    }
    if (error.message === 'event_already_claimed') {
      return res.status(409).json({ message: 'This event is already claimed by another artist profile.' });
    }
    if (error.message === 'venue_already_claimed') {
      return res.status(409).json({ message: 'This event is already linked to another venue profile.' });
    }
    console.error('Error reviewing event claim:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
});

eventRouter.get('/claims/mine', async (req, res) => {
  if (!req.isAuthenticated?.()) {
    return res.status(401).json({ message: 'Not authenticated' });
  }

  try {
    const claims = await knex('event_claim_requests as ecr')
      .join('events as e', 'ecr.event_id', 'e.id')
      .join('artists as a', 'ecr.artist_profile_id', 'a.id')
      .leftJoin('users as reviewer', 'ecr.reviewed_by_user_id', 'reviewer.id')
      .select(
        'ecr.id',
        'ecr.event_id',
        'ecr.artist_profile_id',
        'ecr.claim_type',
        'ecr.status',
        'ecr.created_at',
        'ecr.reviewed_at',
        'ecr.admin_notes',
        'e.title as event_title',
        'e.slug as event_slug',
        'e.date as event_date',
        'e.start_time as event_start_time',
        'e.venue_name as event_venue_name',
        'e.artist_profile_id as current_artist_profile_id',
        'a.display_name as artist_display_name',
        'a.display_name as profile_display_name',
        'a.slug as artist_slug',
        'a.slug as profile_slug',
        'a.profile_type as profile_type',
        'reviewer.email as reviewed_by_email'
      )
      .where('a.user_id', req.user.id)
      .whereNull('a.deleted_at')
      .orderBy('ecr.created_at', 'desc')
      .limit(50);

    return res.json(claims);
  } catch (error) {
    console.error('Error loading user event claims:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
});

/**
 * Claim an imported/promoter/venue-created event for an artist or venue profile.
 * Claiming creates an admin-reviewed request. Approval attaches the event and grants edit access.
 */
eventRouter.post('/:eventId/claim', async (req, res) => {
  if (!req.isAuthenticated?.()) {
    return res.status(401).json({ message: 'Not authenticated' });
  }

  try {
    const { eventId } = req.params;
    const claimType = req.body.claim_type === 'venue' ? 'venue' : 'artist';
    const artistProfileId = Number(req.body.artist_profile_id || req.body.profile_id);

    if (!Number.isInteger(artistProfileId)) {
      return res.status(400).json({
        message: claimType === 'venue'
          ? 'Choose a venue profile to claim this event.'
          : 'Choose an artist profile to claim this event.',
      });
    }

    const event = await findEventById(eventId);
    if (!event) return res.status(404).json({ message: 'Event not found' });
    if (!isApprovedEvent(event) && !req.user.is_admin) {
      return res.status(404).json({ message: 'Event not found' });
    }

    const artistProfile = await knex('artists')
      .select('id', 'user_id', 'display_name', 'slug', 'profile_type', 'is_approved', 'deleted_at')
      .where({ id: artistProfileId })
      .first();

    if (!artistProfile || artistProfile.deleted_at) {
      return res.status(404).json({ message: 'Artist profile not found.' });
    }

    const profileType = artistProfile.profile_type || 'artist';
    if (claimType === 'artist' && profileType !== 'artist' && !req.user.is_admin) {
      return res.status(400).json({ message: 'Choose an artist profile to claim this event.' });
    }

    if (claimType === 'venue' && profileType !== 'venue' && !req.user.is_admin) {
      return res.status(400).json({ message: 'Choose a venue profile to claim this event.' });
    }

    if (artistProfile.user_id !== req.user.id && !req.user.is_admin) {
      return res.status(403).json({
        message: claimType === 'venue'
          ? 'Not authorized to claim for this venue profile.'
          : 'Not authorized to claim for this artist profile.',
      });
    }

    if (claimType === 'artist' && event.artist_profile_id && Number(event.artist_profile_id) !== artistProfileId) {
      return res.status(409).json({
        message: 'This event is already claimed by another artist profile.',
        claimed_artist: event.claimed_artist || null,
      });
    }

    if (claimType === 'venue' && event.venue_profile_id && Number(event.venue_profile_id) !== artistProfileId) {
      return res.status(409).json({
        message: 'This event is already linked to another venue profile.',
        event,
      });
    }

    if (
      (claimType === 'artist' && Number(event.artist_profile_id) === artistProfileId) ||
      (claimType === 'venue' && Number(event.venue_profile_id) === artistProfileId)
    ) {
      return res.status(409).json({
        message: claimType === 'venue'
          ? 'This event is already connected to that venue profile.'
          : 'This event is already connected to that artist profile.',
        event,
      });
    }

    const existingRequest = await knex('event_claim_requests')
      .where({
        event_id: eventId,
        artist_profile_id: artistProfileId,
        claim_type: claimType,
      })
      .first();

    if (existingRequest) {
      if (existingRequest.status === 'pending') {
        return res.status(409).json({
          message: 'This claim request is already waiting for admin review.',
          claim: existingRequest,
        });
      }
      if (existingRequest.status === 'approved') {
        return res.status(409).json({
          message: claimType === 'venue'
            ? 'This event is already connected to that venue profile.'
            : 'This event is already connected to that artist profile.',
          claim: existingRequest,
        });
      }
    }

    const [claim] = await knex('event_claim_requests')
      .insert({
        event_id: eventId,
        artist_profile_id: artistProfileId,
        claim_type: claimType,
        requested_by_user_id: req.user.id,
        status: 'pending',
      })
      .onConflict(['event_id', 'artist_profile_id'])
      .merge({
        claim_type: claimType,
        requested_by_user_id: req.user.id,
        status: 'pending',
        reviewed_by_user_id: null,
        reviewed_at: null,
        admin_notes: null,
        updated_at: knex.fn.now(),
      })
      .returning('*');

    try {
      await sendClaimSubmittedEmail({
        to: req.user.email,
        claim,
        event,
        artist: artistProfile,
      });
    } catch (mailErr) {
      console.error('Claim submitted e-mail failed:', mailErr);
    }

    return res.json({
      claim,
      event,
      message: 'Claim request sent for admin review.',
      prompt: claimType === 'venue'
        ? 'Your venue claim request was sent. Once an admin approves it, this event will be connected to your venue profile and you will be able to edit the full listing.'
        : 'Your claim request was sent. Once an admin approves it, this event will appear on your artist profile and you will be able to edit the full listing.',
      image_hint: isGenericImportedPoster(event)
        ? 'This event is using a generic promoter image. Add a real show poster or profile photo after the claim is approved.'
        : null,
    });
  } catch (error) {
    console.error('Error claiming event:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
});

eventRouter.delete('/:eventId/claim', isAdmin, async (req, res) => {
  try {
    const { eventId } = req.params;
    const event = await findEventById(eventId);
    if (!event) return res.status(404).json({ message: 'Event not found' });

    const [updatedEvent] = await knex('events')
      .where({ id: eventId })
      .update({
        artist_profile_id: null,
        claimed_by_user_id: null,
        claimed_at: null,
        last_edited_by_user_id: req.user.id,
        updated_at: knex.fn.now(),
      })
      .returning('*');

    return res.json({ event: updatedEvent, message: 'Event claim removed.' });
  } catch (error) {
    console.error('Error removing event claim:', error);
    return res.status(500).json({ message: 'Internal server error.' });
  }
});

// Authenticate and establish management rights before the multipart storage
// engine sees a file. A denied or missing event must never create an S3 object.
const requireEventEditAccess = async (req, res, next) => {
  const eventId = Number(req.params.eventId);
  if (!Number.isSafeInteger(eventId) || eventId <= 0) {
    return res.status(400).json({ message: 'A valid event ID is required' });
  }
  try {
    const event = await findEventById(eventId);
    if (!event) return res.status(404).json({ message: 'Event not found' });
    if (!canEditEvent(event, req.user)) {
      return res.status(403).json({ message: 'Not authorized to edit this event' });
    }
    return next();
  } catch (error) {
    console.error('Error checking event edit access:', error);
    return res.status(500).json({ message: 'Internal server error' });
  }
};

const cleanUnusedReplacementPoster = async (file) => {
  if (!file?.key) return;
  try {
    await s3.send(new DeleteObjectCommand({
      Bucket: process.env.AWS_S3_BUCKET_NAME,
      Key: file.key,
    }));
  } catch (cleanupError) {
    console.error('Failed to clean up unused replacement poster:', cleanupError);
  }
};

/**
 * Edit/update event data
 */
eventRouter.put('/:eventId', ensureAuth, requireEventEditAccess, upload.single('poster'), async (req, res) => {
  let replacementCommitted = false;
  try {
    const { eventId } = req.params;
    const event = await findEventById(eventId);
    // Ownership or the record itself may change while uploading. Recheck
    // afterward so a late denial cannot retain an unused replacement object.
    if (!event) {
      await cleanUnusedReplacementPoster(req.file);
      return res.status(404).json({ message: 'Event not found' });
    }
    if (!canEditEvent(event, req.user)) {
      await cleanUnusedReplacementPoster(req.file);
      return res.status(403).json({ message: 'Not authorized to edit this event' });
    }

    const poster = req.file
      ? `https://${process.env.AWS_S3_BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com/${req.file.key}`
      : event.poster;

    const {
      title,
      description,
      location,
      date,
      start_time,
      end_time,
      genre,
      ticket_price,
      age_restriction,
      website_link,
      venue_name,
      venue_profile_id,
      website,
      address,
      region,
    } = req.body;

    const resolvedVenueProfileId = await findVenueProfileIdByInput(knex, {
      venueProfileId: venue_profile_id,
      venueName: venue_name,
    });

    const sanitizedPayload = {
      title,
      description,
      location,
      date,
      start_time,
      end_time,
      genre,
      ticket_price: ticket_price === '' ? null : ticket_price,
      age_restriction,
      website_link,
      venue_name,
      venue_profile_id: resolvedVenueProfileId,
      website,
      address,
      region: normalizeRegion(region || event.region),
      poster,
      last_edited_by_user_id: req.user.id,
      updated_at: knex.fn.now(),
    };

    const updatedEvent = await updateEvent(eventId, sanitizedPayload);
    if (!updatedEvent.length) {
      await cleanUnusedReplacementPoster(req.file);
      return res.status(404).json({ message: 'Event not found' });
    }
    // Do not clean the new poster after the database has referenced it.
    replacementCommitted = true;

    // A previous poster can be shared by other events or profiles. Keep it here;
    // orphan cleanup requires checking references outside this one event.
    res.json({
      event: {
        ...updatedEvent[0],
        can_edit_event: true,
      },
      message: 'Event updated successfully.',
    });

  } catch (error) {
    if (!replacementCommitted) await cleanUnusedReplacementPoster(req.file);
    console.error('Error updating event:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

/**
 * Get single event by ID
 */
eventRouter.get('/:eventId', async (req, res) => {
  try {
    const { eventId } = req.params;
    const event = await findEventById(eventId);
    if (!event) return res.status(404).json({ message: 'Event not found' });
    if (!isApprovedEvent(event) && !canEditEvent(event, req.user)) {
      return res.status(404).json({ message: 'Event not found' });
    }
    res.json(eventResponseForUser(event, req.user, {
      uses_generic_imported_poster: isGenericImportedPoster(event),
    }));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Internal server error.' });
  }
});

/**
 * Get all events
 */
eventRouter.get('/', async (req, res) => {
  try {
    const dateValue = (value) => (
      typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null
    );
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isInteger(requestedLimit)
      ? Math.min(Math.max(requestedLimit, 1), 1000)
      : null;
    const events = await getAllEvents({
      region: req.query.region,
      from: dateValue(req.query.from),
      to: dateValue(req.query.to),
      limit,
    });
    res.json(events.map((event) => eventResponseForUser(event, req.user)));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Internal server error.' });
  }
});

eventRouter.get('/slug/:slug', async (req, res) => {
  try {
    const { slug } = req.params;
    const event = await findBySlug(slug);
    if (!event) return res.status(404).json({ message: 'Event not found' });
    if (!isApprovedEvent(event) && !canEditEvent(event, req.user)) {
      return res.status(404).json({ message: 'Event not found' });
    }
    res.json(eventResponseForUser(event, req.user, {
      uses_generic_imported_poster: isGenericImportedPoster(event),
    }));
  } catch (err) {
    console.error('Error fetching event by slug:', err);
    res.status(500).json({ message: 'Server error' });
  }
});



/**
 * Delete event
 */
eventRouter.delete('/:eventId', async (req, res) => {
  if (!req.isAuthenticated?.()) {
    return res.status(401).json({ message: 'Not authenticated' });
  }

  try {
    const { eventId } = req.params;
    const event = await findEventById(eventId);
    if (!event) return res.status(404).json({ message: 'Event not found' });
    if (!canDeleteEvent(event, req.user)) {
      return res.status(403).json({ message: 'Not authorized to delete this event' });
    }

    const adminNotes = req.body?.admin_notes || null;
    const notifySubmitter = req.user.is_admin && req.body?.notify_submitter === true;
    if (notifySubmitter && event.user_id) {
      try {
        const owner = await findUserById(event.user_id);
        if (owner?.email) {
          await sendEventRejectedEmail({ to: owner.email, event, adminNotes });
        }
      } catch (mailErr) {
        console.error('Event delete/rejection e-mail failed:', mailErr);
      }
    }

    const result = await deleteEvent(eventId);

    if (result) {
      res.status(204).send();
    } else {
      res.status(404).json({ message: 'Event not found' });
    }
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Internal server error.' });
  }
});

module.exports = eventRouter;
