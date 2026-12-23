const express = require('express');
const knex = require('../db/knex');
const { ensureAuth, requireAdmin } = require('../middleware/auth');
const { computeProActive } = require('../utils/proState');
const { communityArtistAccessIsActive, trialIsActive } = require('../utils/access');
const router = express.Router();

const claimable = (profile) => profile && profile.is_shell === true &&
  profile.user_id == null && profile.deleted_at == null && profile.is_approved === true;

const tidy = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
function validEvidenceUrl(value) {
  if (!value) return true;
  try {
    const parsed = new URL(value);
    return ['http:', 'https:'].includes(parsed.protocol) && !!parsed.hostname &&
      !parsed.username && !parsed.password;
  } catch { return false; }
}

const claimView = (db) => db('profile_claim_requests as c')
  .join('artists as p', 'p.id', 'c.profile_id')
  .select('c.*', 'p.slug as profile_slug', 'p.display_name as profile_name', 'p.profile_type');

router.get('/mine', ensureAuth, async (req, res) => {
  try {
    const claims = await claimView(knex).where('c.requested_by_user_id', req.user.id)
      .orderBy('c.created_at', 'desc').orderBy('c.id', 'desc');
    return res.json(claims.map(({ reviewed_by_user_id, ...claim }) => claim));
  } catch (error) {
    console.error('Profile claims list error:', error);
    return res.status(500).json({ message: 'Unable to load your profile claims.' });
  }
});

router.get('/admin/pending', requireAdmin, async (req, res) => {
  try {
    const claims = await claimView(knex)
      .join('users as u', 'u.id', 'c.requested_by_user_id')
      .select('u.email as requester_email', 'u.first_name as requester_first_name', 'u.last_name as requester_last_name',
        'p.website as profile_website', 'p.contact_email as profile_contact_email')
      .where('c.status', 'pending').orderBy('c.created_at', 'asc').orderBy('c.id', 'asc');
    return res.json(claims);
  } catch (error) {
    console.error('Profile claims admin list error:', error);
    return res.status(500).json({ message: 'Unable to load pending profile claims.' });
  }
});

router.post('/admin/:id/review', requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const decision = req.body?.decision;
  const adminNotes = tidy(req.body?.admin_notes, 2000);
  if (!Number.isSafeInteger(id) || id <= 0 || !['approve', 'decline'].includes(decision) || !adminNotes) {
    return res.status(400).json({ message: 'Choose approve or decline and record verification or rejection notes.' });
  }

  try {
    // Always lock profile before claim rows. Submissions take the same lock,
    // making competing claims and replays safe without modifying public data.
    const result = await knex.transaction(async (trx) => {
      const reference = await trx('profile_claim_requests').where({ id }).first();
      if (!reference) return { error: 404, message: 'Profile claim not found.' };
      const profile = await trx('artists').where({ id: reference.profile_id }).forUpdate().first();
      const claim = await trx('profile_claim_requests').where({ id }).forUpdate().first();
      if (!claim) return { error: 404, message: 'Profile claim not found.' };
      if (claim.status !== 'pending') return { error: 409, message: 'This claim has already been reviewed.' };
      const timestamp = new Date();
      if (decision === 'approve') {
        if (!claimable(profile)) return { error: 409, message: 'This profile is no longer available to claim. Decline the request instead.' };
        const user = await trx('users').where({ id: claim.requested_by_user_id }).first();
        if (!user) return { error: 409, message: 'The claimant account no longer exists.' };
        const pro = computeProActive(user, timestamp);
        const trial = trialIsActive(user.trial_ends_at, timestamp);
        // Keep the exact row, slug, photos, public schedule and event references.
        // Only ownership and access metadata are changed by the verification.
        const [updated] = await trx('artists').where({ id: profile.id, is_shell: true })
          .whereNull('user_id').update({
            user_id: user.id,
            is_shell: false,
            shell_claimed_at: timestamp,
            is_approved: true,
            is_listed: profile.is_listed || pro || trial || communityArtistAccessIsActive(timestamp),
            is_pro: pro,
            trial_active: !pro && trial && !communityArtistAccessIsActive(timestamp),
            updated_at: timestamp,
          }).returning('id');
        if (!updated) return { error: 409, message: 'This profile is no longer available to claim.' };
        // Resolve competing claims without ever changing a different profile.
        await trx('profile_claim_requests')
          .where({ profile_id: profile.id, status: 'pending' }).whereNot({ id })
          .update({ status: 'declined', reviewed_by_user_id: req.user.id,
            reviewed_at: timestamp, updated_at: timestamp,
            admin_notes: 'Another ownership request was independently verified and approved.' });
      }
      await trx('profile_claim_requests').where({ id }).update({
        status: decision === 'approve' ? 'approved' : 'declined',
        reviewed_by_user_id: req.user.id,
        reviewed_at: timestamp,
        updated_at: timestamp,
        admin_notes: adminNotes,
      });
      return { claim: await claimView(trx).where('c.id', id).first() };
    });
    if (result.error) return res.status(result.error).json({ message: result.message });
    return res.json(result.claim);
  } catch (error) {
    console.error('Profile claim review error:', error);
    return res.status(500).json({ message: 'Unable to review the profile claim.' });
  }
});

router.post('/:slug', ensureAuth, async (req, res) => {
  const relationship = tidy(req.body?.relationship, 160);
  const evidenceUrl = tidy(req.body?.evidence_url, 1000);
  const note = tidy(req.body?.note, 2000);
  if (!relationship || !(evidenceUrl || note) || !validEvidenceUrl(evidenceUrl)) {
    return res.status(400).json({ message: 'Describe your relationship to the venue, artist or promoter, and provide a verification note or valid website link.' });
  }

  try {
    const result = await knex.transaction(async (trx) => {
      const profile = await trx('artists').where({ slug: req.params.slug }).forUpdate().first();
      if (!profile) return { error: 404, message: 'Profile not found.' };
      if (!claimable(profile)) return { error: 409, message: 'This profile is not available to claim.' };
      const prior = await trx('profile_claim_requests').where({
        profile_id: profile.id, requested_by_user_id: req.user.id, status: 'pending',
      }).first();
      if (prior) return { id: prior.id, profile_id: profile.id, profile_slug: profile.slug, status: 'pending', replay: true };
      const [claim] = await trx('profile_claim_requests').insert({
        profile_id: profile.id, requested_by_user_id: req.user.id,
        relationship, evidence_url: evidenceUrl || null, note: note || null,
      }).returning('*');
      return { id: claim.id, profile_id: profile.id, profile_slug: profile.slug, status: claim.status };
    });
    if (result.error) return res.status(result.error).json({ message: result.message });
    return res.status(result.replay ? 200 : 201).json({
      ...result, message: 'Your ownership request is pending review. The existing public profile stays live in the meantime.',
    });
  } catch (error) {
    console.error('Profile claim submission error:', error);
    return res.status(500).json({ message: 'Unable to submit your profile claim.' });
  }
});

module.exports = router;
