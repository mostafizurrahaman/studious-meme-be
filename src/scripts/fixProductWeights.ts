/* eslint-disable no-console */
// Sets weightKg = 1 on products that have no usable weight (missing, null, 0 or negative).
// Products with a real weight (including ones below 1 kg) are not changed.
//   dry-run (default):  .\node_modules\.bin\ts-node.cmd --transpile-only ./src/scripts/fixProductWeights.ts
//   apply changes:      .\node_modules\.bin\ts-node.cmd --transpile-only ./src/scripts/fixProductWeights.ts --apply
// Runs against DB_URL. --apply first saves the old values to logs/.
import dns from 'dns';
dns.setServers(['1.1.1.1', '8.8.8.8']); // needed for MongoDB SRV resolution

import 'dotenv/config';
import fs from 'fs';
import mongoose from 'mongoose';

const APPLY = process.argv.includes('--apply');

(async () => {
  await mongoose.connect(process.env.DB_URL as string);
  const { host, name } = mongoose.connection;
  const products = mongoose.connection.collection('products');
  const filter = { $or: [{ weightKg: null }, { weightKg: { $lte: 0 } }] };

  console.log(`DB: ${name} (${host})`);

  const docs = await products
    .find(filter, { projection: { sku: 1, title: 1, weightKg: 1 } })
    .toArray();
  const belowOne = await products.countDocuments({
    weightKg: { $gt: 0, $lt: 1 },
  });

  console.log(`Products without a weight: ${docs.length}`);
  console.log(`Products between 0 and 1 kg (not changed): ${belowOne}`);

  if (APPLY && docs.length) {
    fs.mkdirSync('logs', { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = `logs/product_weights_${name}_${stamp}.json`;
    fs.writeFileSync(file, JSON.stringify(docs, null, 2));
    console.log(`Old values saved to ${file}`);

    const result = await products.updateMany(
      { $and: [{ _id: { $in: docs.map(doc => doc._id) } }, filter] },
      { $set: { weightKg: 1 } },
    );
    console.log(`Updated: ${result.modifiedCount}`);
  } else if (!APPLY) {
    console.log('Dry-run only. Nothing changed.');
  }

  await mongoose.disconnect();
})().catch(error => {
  console.error(error);
  process.exit(1);
});
