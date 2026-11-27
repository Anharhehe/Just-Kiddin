// convert-one.js  (lives in Images/, reads config from ../server)
//
// Usage:
//   node convert-one.js <id> --dry                 sizes only, nothing uploaded or changed
//   node convert-one.js <id> --dry --save          same, plus saves original + converted to Images/preview
//   node convert-one.js <id> --dry --save --q=90   try a different WebP quality (default 80)
//   node convert-one.js <id> --q=80                convert, upload, update DB
//   node convert-one.js <id> --rollback            restore the old URL/path in the DB
const path = require('path');
const fs = require('fs');
const { createRequire } = require('module');

const SERVER_DIR = path.resolve(__dirname, '..', 'server');
const ENV_PATH = path.join(SERVER_DIR, '.env');
const SCHEMA_PATH = path.join(SERVER_DIR, 'prisma', 'schema.prisma');

if (!fs.existsSync(ENV_PATH)) throw new Error('Not found: ' + ENV_PATH);
if (!fs.existsSync(SCHEMA_PATH)) throw new Error('Not found: ' + SCHEMA_PATH);

// Load the server's .env before Prisma is created, so DATABASE_URL is set
require('dotenv').config({ path: ENV_PATH });

// Use the Prisma client already generated inside server/node_modules
const serverRequire = createRequire(path.join(SERVER_DIR, 'package.json'));
const { PrismaClient } = serverRequire('@prisma/client');

const sharp = require('sharp');
const { createClient } = require('@supabase/supabase-js');

// Supabase env names: checks a few likely ones
const pick = (...names) => names.map(n => process.env[n]).find(Boolean);
const SUPABASE_URL = pick('SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL');
const SUPABASE_KEY = pick('SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_SERVICE_KEY', 'SUPABASE_SECRET_KEY');
const BUCKET = process.env.SUPABASE_BUCKET || 'product-images';

const prisma = new PrismaClient();
const LOG = path.join(__dirname, 'converted-log.json');
const PREVIEW_DIR = path.join(__dirname, 'preview');
const kb = n => (n / 1024).toFixed(0) + ' KB';

(async () => {
  const args = process.argv.slice(2);
  const id = args.find(a => !a.startsWith('--'));
  const dry = args.includes('--dry');
  const save = args.includes('--save');
  const rollback = args.includes('--rollback');
  const qArg = args.find(a => a.startsWith('--q='));
  const quality = qArg ? Number(qArg.slice(4)) : 80;

  if (!id) throw new Error('Pass a ProductImage id');
  if (!(quality >= 1 && quality <= 100)) throw new Error('--q must be 1-100');

  const log = fs.existsSync(LOG) ? JSON.parse(fs.readFileSync(LOG, 'utf8')) : {};

  // ---- Rollback ----
  if (rollback) {
    const old = log[id];
    if (!old) throw new Error('Nothing to roll back for this id');
    await prisma.productImage.update({ where: { id }, data: { url: old.url, path: old.path } });
    return console.log('Rolled back to:', old.url);
  }

  // ---- Load the row and download the original ----
  const row = await prisma.productImage.findUnique({ where: { id } });
  if (!row) throw new Error('ProductImage not found');
  if (row.path.toLowerCase().endsWith('.webp')) throw new Error('Already webp');

  const res = await fetch(row.url);
  if (!res.ok) throw new Error(`Download failed: ${res.status}`);
  const input = Buffer.from(await res.arrayBuffer());

  // ---- Convert (NO resizing) ----
  // rotate() only applies the EXIF orientation so the photo looks identical;
  // WebP output does not keep the EXIF tag.
  const output = await sharp(input).rotate().webp({ quality }).toBuffer();

  const inMeta = await sharp(input).metadata();
  const outMeta = await sharp(output).metadata();
  const swap = (inMeta.orientation || 1) >= 5;
  const inW = swap ? inMeta.height : inMeta.width;
  const inH = swap ? inMeta.width : inMeta.height;

  console.log(`Quality: ${quality}`);
  console.log('Before:', kb(input.length), `${inW}x${inH}`);
  console.log('After: ', kb(output.length), `${outMeta.width}x${outMeta.height}`);
  console.log('Saved: ', (100 - (output.length / input.length) * 100).toFixed(0) + '%');

  if (inW !== outMeta.width || inH !== outMeta.height) {
    throw new Error('Dimensions changed. Stopping.');
  }

  // ---- Optional: save files locally for visual comparison ----
  if (save) {
    fs.mkdirSync(PREVIEW_DIR, { recursive: true });
    const ext = path.extname(row.path) || '.jpg';
    fs.writeFileSync(path.join(PREVIEW_DIR, `original${ext.toLowerCase()}`), input);
    fs.writeFileSync(path.join(PREVIEW_DIR, `converted-q${quality}.webp`), output);
    console.log('Saved previews to:', PREVIEW_DIR);
  }

  if (dry) return console.log('Dry run: nothing uploaded or changed.');

  // ---- Upload + update DB ----
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    const found = Object.keys(process.env).filter(k => k.includes('SUPABASE'));
    throw new Error('Supabase URL/service key not found in server/.env. Names containing SUPABASE: ' + (found.join(', ') || 'none'));
  }
  const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

  const newPath = row.path.replace(/\.[^.]+$/, '.webp');
  const { error } = await supabase.storage.from(BUCKET).upload(newPath, output, {
    contentType: 'image/webp',
    cacheControl: '31536000', // 1 year browser cache
    upsert: false,
  });
  if (error) throw error;

  const newUrl = supabase.storage.from(BUCKET).getPublicUrl(newPath).data.publicUrl;

  log[id] = { url: row.url, path: row.path }; // saved for rollback
  fs.writeFileSync(LOG, JSON.stringify(log, null, 2));

  await prisma.productImage.update({ where: { id }, data: { url: newUrl, path: newPath } });
  console.log('Done. New URL:', newUrl);
})()
  .catch(e => console.error('ERROR:', e.message))
  .finally(() => prisma.$disconnect());