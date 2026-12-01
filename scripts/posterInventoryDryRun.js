#!/usr/bin/env node
// Run with database read-only credentials and S3 ListBucket permission:
// NODE_ENV=production node scripts/posterInventoryDryRun.js
// Never issues an S3 delete, tag, copy or object update, or a database write.
const IMAGE_KEY = /^events\/[^/]+\.(?:jpe?g|png|webp|avif|gif)$/i;
const MIN_AGE_DAYS = 90;
const REQUIRED_FIELDS = { events: 'poster', artists: 'profile_image', users: 'profile_picture', import_events: 'image_url', import_batches: 'raw_text' };
const REFERENCE_FIELDS = {
  events: ['poster', 'description', 'website', 'website_link'],
  artists: ['profile_image', 'promo_photo', 'press_kit', 'stage_plot', 'bio'],
  users: ['profile_picture'],
  import_events: ['poster', 'image_url', 'description', 'raw_block'],
  import_batches: ['raw_text'],
};

const s3Key = (address, bucket) => {
  try {
    const url = new URL(address);
    if (!['https:', 'http:'].includes(url.protocol)) return null;
    const virtual = url.hostname.startsWith(`${bucket}.s3`) && /\.s3(?:[.-][a-z0-9-]+)*\.amazonaws\.com$/i.test(url.hostname);
    const pathStyle = /^s3(?:[.-][a-z0-9-]+)*\.amazonaws\.com$/i.test(url.hostname) && url.pathname.startsWith(`/${bucket}/`);
    if (!virtual && !pathStyle) return null;
    return decodeURIComponent(url.pathname.slice(pathStyle ? bucket.length + 2 : 1));
  } catch {
    return null;
  }
};

const addReferences = (fields, bucket, references) => {
  for (const value of Object.values(fields)) {
    if (typeof value !== 'string') continue;
    // Check complete values first, then URLs embedded in descriptions or import text.
    for (const address of [value.trim(), ...(value.match(/https?:\/\/[^\s<>"')\]]+/gi) || [])]) {
      const key = s3Key(address, bucket);
      if (key) references.add(key);
    }
  }
};

const summarize = (objects, references, asOf) => {
  const cutoff = asOf.valueOf() - MIN_AGE_DAYS * 86400000;
  const unreferenced = [];
  let totalBytes = 0;
  let heldByReference = 0;
  let recentOrUnknown = 0;
  for (const { Key, Size, LastModified } of objects) {
    if (!IMAGE_KEY.test(Key)) continue;
    totalBytes += Size;
    if (references.has(Key)) {
      heldByReference++;
      continue;
    }
    if (!LastModified || !Number.isFinite(new Date(LastModified).valueOf()) || new Date(LastModified).valueOf() >= cutoff) {
      recentOrUnknown++;
      continue;
    }
    unreferenced.push({ key: Key, bytes: Size, lastModified: LastModified });
  }
  return {
    checkedAt: asOf,
    scope: 'events/ uploads only; no object changes',
    minimumAgeDays: MIN_AGE_DAYS,
    totalBytes,
    heldByReference,
    recentOrUnknown,
    unreferencedCandidateBytes: unreferenced.reduce((sum, object) => sum + object.bytes, 0),
    // External shares, restores, and deployment configs are not covered; none are approved deletions.
    unreferencedCandidates: unreferenced,
  };
};

async function run() {
  require('dotenv').config({ quiet: true });
  const { S3Client, paginateListObjectsV2 } = require('@aws-sdk/client-s3');
  const knex = require('../db/knex');
  const bucket = process.env.AWS_S3_BUCKET_NAME;
  if (!bucket) throw new Error('AWS_S3_BUCKET_NAME is required.');
  const asOf = new Date();
  const s3 = new S3Client({ region: process.env.AWS_REGION });
  try {
    const references = await knex.transaction(async (trx) => {
      const references = new Set();
      for (const [table, fields] of Object.entries(REFERENCE_FIELDS)) {
        const names = await trx(table).columnInfo();
        const known = fields.filter(field => Object.hasOwn(names, field));
        if (!Object.hasOwn(names, REQUIRED_FIELDS[table])) {
          throw new Error(`Expected reference column missing: ${table}.${REQUIRED_FIELDS[table]}.`);
        }
        const records = await trx(table).select(...known);
        for (const record of records) addReferences(record, bucket, references);
      }
      return references;
    }, { readOnly: true, isolationLevel: 'repeatable read' });
    const objects = [];
    for await (const page of paginateListObjectsV2({ client: s3 }, { Bucket: bucket, Prefix: 'events/' })) {
      objects.push(...(page.Contents || []));
    }
    console.log(JSON.stringify(summarize(objects, references, asOf), null, 2));
  } finally {
    s3.destroy();
    await knex.destroy();
  }
}
if (require.main === module) {
  run().catch((error) => {
    console.error('Poster inventory did not complete:', error.message);
    process.exitCode = 1;
  });
}
module.exports = { addReferences, s3Key, summarize };
