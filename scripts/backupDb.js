/**
 * Full database backup (read-only).
 *
 * Exports every collection to backups/<timestamp>/<collection>.json
 * in Extended JSON, so ObjectIds, dates and decimals are kept exactly.
 *
 * Usage (needs MONGO_DATABASE_BASE_URI in .env):
 *   node scripts/backupDb.js
 */
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");

const { EJSON } = mongoose.mongo.BSON;

const run = async () => {
  const uri = process.env.MONGO_DATABASE_BASE_URI;
  if (!uri) {
    console.error("MONGO_DATABASE_BASE_URI is not set");
    process.exit(1);
  }

  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
  const db = mongoose.connection.db;

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = path.join(__dirname, "..", "backups", stamp);
  fs.mkdirSync(outDir, { recursive: true });

  const collections = await db.listCollections({}, { nameOnly: true }).toArray();
  let total = 0;

  for (const { name } of collections) {
    const file = fs.createWriteStream(path.join(outDir, `${name}.json`));
    file.write("[\n");
    let count = 0;
    for await (const doc of db.collection(name).find({})) {
      file.write((count ? ",\n" : "") + EJSON.stringify(doc, { relaxed: false }));
      count++;
    }
    file.write("\n]\n");
    await new Promise((resolve) => file.end(resolve));
    console.log(`${name}: ${count}`);
    total += count;
  }

  console.log(`Done: ${collections.length} collections, ${total} documents → ${outDir}`);
  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error("Backup failed:", err.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
