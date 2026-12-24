const express = require('express');
const crypto = require('crypto');
const { REGION_ALL, REGION_SLUGS, DEFAULT_REGION } = require('../utils/regions');

const SUBSCRIPTION_FIELDS = [
  'id', 'email', 'newsletter_opt_in_at', 'newsletter_opt_out_at',
  'newsletter_region', 'newsletter_unsubscribe_token',
];
const PREFERENCE_FIELDS = [
  'newsletter_opt_in_at', 'newsletter_opt_out_at', 'newsletter_region',
];
const REGIONS = [REGION_ALL, ...REGION_SLUGS];

const isNewsletterRegion = (value) =>
  typeof value === 'string' && REGIONS.includes(value);

const preferencesResponse = (row) => ({
  subscribed: Boolean(row.newsletter_opt_in_at && !row.newsletter_opt_out_at && isNewsletterRegion(row.newsletter_region)),
  region: isNewsletterRegion(row.newsletter_region) ? row.newsletter_region : DEFAULT_REGION,
});

// Newsletter consent is independent from account registration and transactional mail.
const eligibleUsers = (db, region) => {
  const query = db('users')
    .whereNotNull('email')
    .whereNotNull('newsletter_opt_in_at')
    .whereNull('newsletter_opt_out_at')
    .whereIn('newsletter_region', REGIONS);
  if (region !== REGION_ALL) query.whereIn('newsletter_region', [region, REGION_ALL]);
  return query;
};

const createNewsletterRouter = ({ db, sendNewsletterEmail, unsubscribeUrl }) => {
  const router = express.Router();
  const authenticated = (req, res, next) => {
    if (!req.isAuthenticated?.() || !req.user?.id) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    return next();
  };

  router.get('/preferences', authenticated, async (req, res) => {
    try {
      const row = await db('users').where({ id: req.user.id }).first(...PREFERENCE_FIELDS);
      if (!row) return res.status(404).json({ message: 'Account not found.' });
      return res.json(preferencesResponse(row));
    } catch (error) {
      console.error('Newsletter preferences read failed:', error);
      return res.status(500).json({ message: 'Unable to read newsletter preferences.' });
    }
  });

  router.put('/preferences', authenticated, async (req, res) => {
    const { subscribed, region } = req.body || {};
    // Never infer consent from a missing field, truthy string or account creation.
    if (typeof subscribed !== 'boolean' || !isNewsletterRegion(region)) {
      return res.status(400).json({ message: 'Choose whether to subscribe and select a valid region.' });
    }
    try {
      const [updated] = await db('users').where({ id: req.user.id })
        .update({
          newsletter_region: region,
          // Preserve prior consent time for active subscriptions; only explicit
          // re-subscription clears an earlier unsubscribe timestamp.
          ...(subscribed ? {
            newsletter_opt_in_at: db.raw(
              'CASE WHEN newsletter_opt_out_at IS NULL THEN COALESCE(newsletter_opt_in_at, CURRENT_TIMESTAMP) ELSE CURRENT_TIMESTAMP END'
            ),
            newsletter_opt_out_at: null,
          } : {
            newsletter_opt_out_at: db.raw('COALESCE(newsletter_opt_out_at, CURRENT_TIMESTAMP)'),
          }),
        })
        .returning(PREFERENCE_FIELDS);
      if (!updated) return res.status(404).json({ message: 'Account not found.' });
      return res.json(preferencesResponse(updated));
    } catch (error) {
      console.error('Newsletter preferences update failed:', error);
      return res.status(500).json({ message: 'Unable to save newsletter preferences.' });
    }
  });

  router.post(['/', '/opt-in'], async (req, res) => {
    if (!req.isAuthenticated?.() || !req.user?.is_admin) {
      return res.status(403).json({ message: 'Not authorized' });
    }
    const subject = String(req.body?.subject || '').trim();
    const message = String(req.body?.message || '').trim();
    const previewText = String(req.body?.preview_text || '').trim();
    const dryRun = req.body?.dry_run === true;
    // Omitted region keeps compatibility with existing platform-wide admin email
    // composer. A region-specific issue includes people who selected that region
    // and people who elected to receive all Front Range issues.
    const region = req.body?.region ?? REGION_ALL;
    if (!subject || !message || !isNewsletterRegion(region)) {
      return res.status(400).json({ message: 'Subject, message and a valid region are required.' });
    }

    try {
      const users = await eligibleUsers(db, region)
        .select(...SUBSCRIPTION_FIELDS).orderBy('id', 'asc');
      const recipientsByEmail = new Map();
      for (const user of users) {
        const email = String(user.email || '').trim().toLowerCase();
        if (email && email.includes('@') && !recipientsByEmail.has(email)) {
          recipientsByEmail.set(email, user);
        }
      }
      const recipients = Array.from(recipientsByEmail.values());

      if (dryRun) {
        return res.json({
          dry_run: true,
          opt_in_only: true,
          recipient_count: recipients.length,
          region,
          message: `${recipients.length} explicitly subscribed users would receive this newsletter.`,
        });
      }

      let sentCount = 0;
      let skippedCount = 0;
      const failed = [];
      for (const user of recipients) {
        // Recheck consent/region/email and initialize a token atomically. Do not
        // hold a DB transaction open while talking to the external mail provider.
        await eligibleUsers(db, region)
          .where({ id: user.id, email: user.email })
          .whereNull('newsletter_unsubscribe_token')
          .update({ newsletter_unsubscribe_token: crypto.randomBytes(32).toString('hex') });
        const current = await eligibleUsers(db, region)
          .where({ id: user.id, email: user.email })
          .first('newsletter_unsubscribe_token');
        if (!current?.newsletter_unsubscribe_token) {
          skippedCount += 1;
          continue;
        }
        try {
          await sendNewsletterEmail({
            to: user.email,
            subject,
            message,
            previewText,
            unsubscribeUrl: unsubscribeUrl(current.newsletter_unsubscribe_token),
          });
          sentCount += 1;
        } catch (error) {
          console.error('Newsletter e-mail failed:', user.email, error);
          failed.push(user.email);
        }
      }

      return res.json({
        opt_in_only: true,
        sent_count: sentCount,
        failed_count: failed.length,
        skipped_count: skippedCount,
        failed,
        region,
        message: `Newsletter sent to ${sentCount} explicitly subscribed users.`,
      });
    } catch (error) {
      console.error('Newsletter send failed:', error);
      return res.status(500).json({ message: 'Unable to send newsletter.' });
    }
  });

  // Preserve the public token-based unsubscribe path and old tokens. Updating
  // opt-out is idempotent and leaves the opt-in record for consent history.
  router.post('/unsubscribe/:token', async (req, res) => {
    const token = String(req.params.token || '').trim();
    if (!token) return res.status(400).json({ message: 'Invalid unsubscribe link.' });
    try {
      const [updated] = await db('users')
        .where({ newsletter_unsubscribe_token: token })
        .update({ newsletter_opt_out_at: db.raw('COALESCE(newsletter_opt_out_at, CURRENT_TIMESTAMP)') })
        .returning(['id']);
      if (!updated) return res.status(404).json({ message: 'Unsubscribe link not found.' });
      return res.json({ message: 'You have been unsubscribed from platform update emails.' });
    } catch (error) {
      console.error('Newsletter unsubscribe failed:', error);
      return res.status(500).json({ message: 'Unable to unsubscribe right now.' });
    }
  });

  return router;
};

module.exports = { createNewsletterRouter, preferencesResponse, eligibleUsers };
