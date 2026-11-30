const crypto = require('node:crypto');
const path = require('node:path');
const sharp = require('sharp');
const { sequelize } = require('../../bootstrap/database');
const s3 = require('../../services/s3.service');
const { ok, fail } = require('./dogs.helper');

const MAX_BYTES = 10 * 1024 * 1024;
const TYPES = new Map([['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.png', 'image/png'], ['.webp', 'image/webp']]);
const allowed = (file) => {
  const name = String(file?.originalname || '').replace(/^.*[\\/]/, '');
  const extension = path.extname(name).toLowerCase();
  return TYPES.has(extension) && [TYPES.get(extension), ...(extension === '.jpg' || extension === '.jpeg' ? ['image/jpg'] : [])].includes(String(file.mimetype || '').toLowerCase())
    && !/\.(?:php\d?|phtml|js|html?|svg|exe|bat|cmd|sh|ps1)\./i.test(name);
};
const filename = (name) => String(name || 'photo').replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '').replace(/\s+/g, '_').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 80) || 'photo';

const upload = async (id, file) => {
  if (!allowed(file)) return fail(400, 'photo', 'Only JPG, PNG or WEBP images are allowed.');
  if (!file.buffer?.length) return fail(400, 'photo', 'Please choose a photo to upload.');
  if (file.buffer.length > MAX_BYTES) return fail(400, 'photo', 'Photo must be 10 MB or less.');
  const [[dog]] = await sequelize.query('SELECT id, userid, dog_image_url FROM dtm_dogs WHERE id = :id', { replacements: { id } });
  if (!dog) return fail(404, 'dog_not_found', 'That dog does not exist.');
  if (!dog.userid) return fail(409, 'dog_owner_missing', 'This dog has no owner folder for photos.');
  let main;
  let thumb;
  try {
    main = await sharp(file.buffer).rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 88, mozjpeg: true, chromaSubsampling: '4:4:4' }).toBuffer();
    thumb = await sharp(file.buffer).rotate().resize(200, 200, { fit: 'cover' })
      .jpeg({ quality: 82, mozjpeg: true, chromaSubsampling: '4:4:4' }).toBuffer();
  } catch {
    return fail(400, 'photo', 'That file is not a valid image. Please upload a JPG, PNG or WEBP image.');
  }
  const stem = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const base = `${dog.userid}/dog/${stem}`;
  const name = filename(file.originalname);
  const stored = await s3.putPhotos([
    { key: `${base}_main_${name}.jpg`, body: main },
    { key: `${base}_thumb_${name}.jpg`, body: thumb },
  ]);
  if (stored.error) return fail(503, 'storage', stored.error === 'not_configured'
    ? 'Photo storage is not configured for the admin.' : 'The photo could not be stored right now. Please try again.');
  return ok('Photo uploaded.', 'dog_photo', { ownerId: dog.userid,
    value: JSON.stringify({ image_main_url: stored.urls[0], image_thumb_medium: stored.urls[1] }) });
};

module.exports = { MAX_BYTES, allowed, upload };
