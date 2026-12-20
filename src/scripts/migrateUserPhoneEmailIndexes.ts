/* eslint-disable no-console */
// Prepares the users collection for "phone mandatory + unique, email optional + unique".
//   dry-run (default):  .\node_modules\.bin\ts-node.cmd --transpile-only ./src/scripts/migrateUserPhoneEmailIndexes.ts
//   apply changes:      .\node_modules\.bin\ts-node.cmd --transpile-only ./src/scripts/migrateUserPhoneEmailIndexes.ts --apply
// Steps:
//   1. normalize real phones to 01XXXXXXXXX
//   2. $unset phone when it is "N/A" / empty / unusable (so it no longer collides in the unique index)
//   3. $unset email when it is an empty string
//   4. abort if two accounts would share the same phone/email after normalization
//   5. drop the old non-partial `email_1` index and create the two partial unique indexes
import dns from 'dns';
dns.setServers(['1.1.1.1', '8.8.8.8']); // needed for MongoDB SRV resolution

import 'dotenv/config';
import mongoose from 'mongoose';
import { normalizePhone } from '../app/modules/User/user.identifier';

const APPLY = process.argv.includes('--apply');

(async () => {
  await mongoose.connect(process.env.DB_URL as string);
  const users = mongoose.connection.collection('users');

  const docs = await users
    .find({}, { projection: { phone: 1, email: 1 } })
    .toArray();

  const phoneOwners = new Map<string, string[]>();
  const emailOwners = new Map<string, string[]>();
  const phoneUpdates: { _id: unknown; set?: string; unset?: boolean }[] = [];
  const emailUnsets: unknown[] = [];

  for (const d of docs) {
    if ('phone' in d) {
      const n = normalizePhone(d.phone as string);
      if (!n) phoneUpdates.push({ _id: d._id, unset: true });
      else {
        if (n !== d.phone) phoneUpdates.push({ _id: d._id, set: n });
        phoneOwners.set(n, [...(phoneOwners.get(n) ?? []), String(d._id)]);
      }
    }
    if ('email' in d) {
      const e = typeof d.email === 'string' ? d.email.trim().toLowerCase() : '';
      if (!e) emailUnsets.push(d._id);
      else emailOwners.set(e, [...(emailOwners.get(e) ?? []), String(d._id)]);
    }
  }

  const dupPhones = [...phoneOwners].filter(([, ids]) => ids.length > 1);
  const dupEmails = [...emailOwners].filter(([, ids]) => ids.length > 1);

  console.log('users                        :', docs.length);
  console.log('phones to unset (N/A/empty)  :', phoneUpdates.filter((u) => u.unset).length);
  console.log('phones to normalize          :', phoneUpdates.filter((u) => u.set).length);
  console.log('empty emails to unset        :', emailUnsets.length);
  console.log('duplicate phones             :', dupPhones.length);
  console.log('duplicate emails             :', dupEmails.length);

  if (dupPhones.length || dupEmails.length) {
    console.error('\nAborting: fix these duplicates first', { dupPhones, dupEmails });
    process.exit(1);
  }

  const indexes = await users.indexes();
  console.log('existing indexes             :', indexes.map((i) => i.name).join(', '));

  if (!APPLY) {
    console.log('\nDRY RUN - nothing was changed. Re-run with --apply to migrate.');
    await mongoose.disconnect();
    return;
  }

  for (const u of phoneUpdates) {
    await users.updateOne(
      { _id: u._id as never },
      u.unset ? { $unset: { phone: '' } } : { $set: { phone: u.set } },
    );
  }
  if (emailUnsets.length) {
    await users.updateMany(
      { _id: { $in: emailUnsets as never[] } },
      { $unset: { email: '' } },
    );
  }

  // old schema-level unique index on email (not partial) would reject several users without email
  if (indexes.some((i) => i.name === 'email_1')) await users.dropIndex('email_1');

  await users.createIndex(
    { phone: 1 },
    {
      name: 'user_phone_unique_idx',
      unique: true,
      partialFilterExpression: { phone: { $type: 'string' } },
    },
  );
  await users.createIndex(
    { email: 1 },
    {
      name: 'user_email_unique_idx',
      unique: true,
      partialFilterExpression: { email: { $type: 'string' } },
    },
  );

  console.log('\nMigration applied.');
  await mongoose.disconnect();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
