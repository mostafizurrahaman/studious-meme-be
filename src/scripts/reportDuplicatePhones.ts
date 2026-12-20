/* eslint-disable @typescript-eslint/no-explicit-any, no-console */
// READ-ONLY report: which phone numbers are used, and which are shared by multiple accounts.
// Run: .\node_modules\.bin\ts-node.cmd --transpile-only ./src/scripts/reportDuplicatePhones.ts
import dns from 'dns';
dns.setServers(['1.1.1.1', '8.8.8.8']); // needed for MongoDB SRV resolution

import 'dotenv/config';
import fs from 'fs';
import mongoose from 'mongoose';

// Normalize to Bangladesh local format 01XXXXXXXXX so +8801.../8801.../01... are treated as the same number
const normalize = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  let d = raw.replace(/[^\d+]/g, '');
  if (!d || d.toUpperCase() === 'N/A') return null;
  d = d.replace(/^\+/, '');
  if (d.startsWith('880')) d = d.slice(2);
  if (/^1\d{9}$/.test(d)) d = '0' + d;
  return d;
};

(async () => {
  await mongoose.connect(process.env.DB_URL as string);
  const users = await mongoose.connection
    .collection('users')
    .find(
      {},
      {
        projection: {
          name: 1,
          email: 1,
          phone: 1,
          role: 1,
          isVerifiedByOTP: 1,
          isActive: 1,
          isDeleted: 1,
          createdAt: 1,
        },
      },
    )
    .toArray();

  const withoutPhone: any[] = [];
  const invalidFormat: any[] = [];
  const groups = new Map<string, any[]>();

  for (const u of users) {
    const n = normalize(u.phone);
    if (!n) {
      withoutPhone.push(u);
      continue;
    }
    if (!/^01\d{9}$/.test(n)) invalidFormat.push({ ...u, normalized: n });
    if (!groups.has(n)) groups.set(n, []);
    groups.get(n)!.push(u);
  }

  const row = (u: any) => ({
    id: String(u._id),
    name: u.name,
    email: u.email,
    rawPhone: u.phone,
    role: u.role,
    verified: u.isVerifiedByOTP,
    active: u.isActive,
    deleted: u.isDeleted === true,
    createdAt: u.createdAt,
  });

  const duplicates = [...groups.entries()]
    .filter(([, list]) => list.length > 1)
    .map(([phone, list]) => ({ phone, count: list.length, accounts: list.map(row) }))
    .sort((a, b) => b.count - a.count);

  const used = [...groups.entries()].map(([phone, list]) => ({
    phone,
    count: list.length,
  }));

  const report = {
    totalUsers: users.length,
    usersWithRealPhone: users.length - withoutPhone.length,
    usersWithoutPhone_NA_or_empty: withoutPhone.length,
    distinctPhonesUsed: used.length,
    duplicatePhoneCount: duplicates.length,
    accountsAffectedByDuplicates: duplicates.reduce((s, d) => s + d.count, 0),
    invalidFormatPhones: invalidFormat.map((u) => ({ ...row(u), normalized: u.normalized })),
    duplicates,
    usedPhones: used.map((u) => u.phone),
  };

  const out = process.argv[2] || 'phone-report.json';
  fs.writeFileSync(out, JSON.stringify(report, null, 2));

  console.log('Total users                 :', report.totalUsers);
  console.log('Users with a real phone     :', report.usersWithRealPhone);
  console.log('Users with N/A or no phone  :', report.usersWithoutPhone_NA_or_empty);
  console.log('Distinct phones in use      :', report.distinctPhonesUsed);
  console.log('Duplicate phone numbers     :', report.duplicatePhoneCount);
  console.log('Accounts sharing a phone    :', report.accountsAffectedByDuplicates);
  console.log('Invalid-format phones       :', report.invalidFormatPhones.length);
  for (const d of duplicates) {
    console.log(`\n${d.phone}  (${d.count} accounts)`);
    for (const a of d.accounts)
      console.log(
        `  - ${a.email} | ${a.name} | role=${a.role} verified=${a.verified} active=${a.active} deleted=${a.deleted} | raw="${a.rawPhone}"`,
      );
  }
  console.log('\nFull report written to', out);
  await mongoose.disconnect();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
