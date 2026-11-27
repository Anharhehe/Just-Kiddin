// convert-batch.js  (lives in Images/, reads config from ../server)
//
// Usage:
//   node convert-batch.js --dry --limit=5     preview 5 images, changes nothing
//   node convert-batch.js --limit=5           convert 5 images
//   node convert-batch.js                     convert everything left
//   node convert-batch.js --rollback-all      restore every converted image from the log
const path = require('path');
const fs = require('fs');
const { createRequire } = require('module');

const SERVER_DIR = path.resolve(__dirname, '..', 'server');
const ENV_PATH = path.join(SERVER_DIR, '.env');
if (!fs.existsSync(ENV_PATH)) throw new Error('Not found: ' + ENV_PATH);
require('dotenv').config({ path: ENV_PATH });

const serverRequire = createRequire(path.join(SERVER_DIR, 'package.json'));
const { PrismaClient } = serverRequire('@prisma/client');
const sharp = require('sharp');
const { createClient } = require('@supabase/supabase-js');

const pick = (...names) => names.map(n => process.env[n]).find(Boolean);
const SUPABASE_URL = pick('SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL');
const SUPABASE_KEY = pick('SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_SERVICE_KEY', 'SUPABASE_SECRET_KEY');
const BUCKET = process.env.SUPABASE_BUCKET || 'product-images';

const prisma = new PrismaClient();
const LOG = path.join(__dirname, 'converted-log.json');
const kb = n => (n / 1024).toFixed(0) + ' KB';

(async () => {
  const args = process.argv.slice(2);
  const dry = args.includes('--dry');
  const rollbackAll = args.includes('--rollback-all');
  const limitArg = args.find(a => a.startsWith('--limit='));
  const limit = limitArg ? Number(limitArg.slice(8)) : undefined;
  const qArg = args.find(a => a.startsWith('--q='));
  const quality = qArg ? Number(qArg.slice(4)) : 80;

  const log = fs.existsSync(LOG) ? JSON.parse(fs.readFileSync(LOG, 'utf8')) : {};

  // ---- Rollback everything in the log ----
  if (rollbackAll) {
    const ids = Object.keys(log);
    for (const id of ids) {
      await prisma.productImage.update({ where: { id }, data: { url: log[id].url, path: log[id].path } });
      console.log('Rolled back', id);
    }
    return console.log(`Rolled back ${ids.length} images.`);
  }

  if (!dry && (!SUPABASE_URL || !SUPABASE_KEY)) {
    throw new Error('Supabase URL/service key not found in server/.env');
  }
  const supabase = !dry ? createClient(SUPABASE_URL, SUPABASE_KEY) : null;

  // Only images that are not already webp
  const rows = await prisma.productImage.findMany({
    where: { NOT: { path: { endsWith: '.webp', mode: 'insensitive' } } },
    orderBy: { createdAt: 'asc' },
    take: limit,
  });
  console.log(`${dry ? '[DRY RUN] ' : ''}Processing ${rows.length} images at quality ${quality}\n`);

  let before = 0, after = 0, ok = 0, failed = 0;

  for (const row of rows) {
    try {
      const res = await fetch(row.url);
      if (!res.ok) throw new Error(`download ${res.status}`);
      const input = Buffer.from(await res.arrayBuffer());

      // NO resizing. rotate() only applies EXIF orientation.
      const output = await sharp(input).rotate().webp({ quality }).toBuffer();

      const inMeta = await sharp(input).metadata();
      const outMeta = await sharp(output).metadata();
      const swap = (inMeta.orientation || 1) >= 5;
      const inW = swap ? inMeta.height : inMeta.width;
      const inH = swap ? inMeta.width : inMeta.height;
      if (inW !== outMeta.width || inH !== outMeta.height) {
        throw new Error(`dimensions changed (${inW}x${inH} -> ${outMeta.width}x${outMeta.height}), skipped`);
      }

      if (!dry) {
        const newPath = row.path.replace(/\.[^.]+$/, '.webp');
        const { error } = await supabase.storage.from(BUCKET).upload(newPath, output, {
          contentType: 'image/webp',
          cacheControl: '31536000',
          upsert: true, // safe if a previous run uploaded but did not finish the DB update
        });
        if (error) throw error;
        const newUrl = supabase.storage.from(BUCKET).getPublicUrl(newPath).data.publicUrl;

        log[row.id] = { url: row.url, path: row.path };
        fs.writeFileSync(LOG, JSON.stringify(log, null, 2)); // saved BEFORE the DB update
        await prisma.productImage.update({ where: { id: row.id }, data: { url: newUrl, path: newPath } });
      }

      before += input.length;
      after += output.length;
      ok++;
      console.log(`OK   ${row.id}  ${kb(input.length)} -> ${kb(output.length)}  ${inW}x${inH}`);
    } catch (e) {
      failed++;
      console.error(`FAIL ${row.id}: ${e.message}`); // this image is left untouched
    }
  }

  console.log(`\nDone. OK: ${ok}, failed: ${failed}`);
  if (ok) {
    console.log(`Total: ${(before / 1048576).toFixed(2)} MB -> ${(after / 1048576).toFixed(2)} MB (saved ${(100 - (after / before) * 100).toFixed(0)}%)`);
  }
})()
  .catch(e => console.error('ERROR:', e.message))
  .finally(() => prisma.$disconnect());