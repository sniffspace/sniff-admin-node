// Create an owner draft and delete an unbooked dog using existing tables only.
// No email, SMS, push, OTP or notification-outbox dependency exists here.
const { sequelize } = require('../../bootstrap/database');
const { siteNow, utcNow } = require('../../helpers/clock.helper');
const log = require('../../helpers/log.helper');
const s3 = require('../../services/s3.service');
const { ok, fail } = require('./dogs.helper');
const { strictChangeError, pendingBookingSql } = require('./dogs.status');

const dogLog = async ({ id, ownerId, action, summary, changes, adminId, transaction }) => sequelize.query(
  `INSERT INTO dtm_dog_logs (dog_id, user_id, actor_role, action, summary, changes, metadata, createdAt)
   VALUES (:id, :ownerId, 'system', :action, :summary, :changes, :metadata, :created)`, {
    replacements: { id, ownerId, action, summary, changes: changes == null ? null : JSON.stringify(changes),
      metadata: JSON.stringify({ admin_id: adminId }), created: utcNow() }, transaction,
  });

const create = async (input, actor) => {
  for (const key of ['name', 'breed', 'description', 'weight', 'birthdate', 'vaccinationdate']) {
    const message = strictChangeError(key, input[key]);
    // The field is named, so the form shows the message under it (owner, 3 Dec 2026).
    if (message) return { ...fail(422, 'dog_validation', message), data: { field: key } };
  }
  const result = await sequelize.transaction(async (transaction) => {
    const [owners] = await sequelize.query(`SELECT id, access_level, account_type, active, is_deleted FROM dtm_user WHERE id = :id FOR UPDATE`,
      { replacements: { id: input.owner_id }, transaction });
    const owner = owners[0];
    if (!owner || owner.access_level !== 'front' || String(owner.is_deleted) === '1') return fail(404, 'owner_not_found', 'That dog owner does not exist.');
    if (String(owner.active) !== '1' || !['dog', 'both'].includes(owner.account_type)) return fail(409, 'owner_unavailable', 'Choose an active dog owner account.');
    const data = {
      ownerId: input.owner_id, name: input.name, birthdate: input.birthdate, gender: input.gender, vaccinationdate: input.vaccinationdate,
      size: input.size, breed: input.breed || null, description: input.description || null, weight: input.weight ?? null,
      desexed: input.desexed ? 1 : 0, socialisation: input.socialisation ?? null, energylevel: input.energylevel || null,
      trainingLevel: input.training_level || null, behaviour: JSON.stringify(input.behaviourtraits || []), activities: JSON.stringify(input.favouriteactivities || []),
      created: siteNow(), updated: utcNow(), suspend: input.vaccinationdate < siteNow().slice(0, 10) ? '1' : '0',
    };
    await sequelize.query(`INSERT INTO dtm_dogs (userid, dogid, name, birthdate, gender, vaccinationdate, size, breed, description, weight,
      desexed, socialisation, energylevel, training_level, behaviourtraits, favouriteactivities, createddate, updated_date, created_by, updated_by,
      isactive, suspend, draft, dogwaiver, dogwaivertime, avg_rating, total_review)
      VALUES (:ownerId, 0, :name, :birthdate, :gender, :vaccinationdate, :size, :breed, :description, :weight,
      :desexed, :socialisation, :energylevel, :trainingLevel, :behaviour, :activities, :created, :updated, :ownerId, :ownerId,
      0, :suspend, 1, 0, NULL, 0, 0)`, { replacements: data, transaction });
    const [[row]] = await sequelize.query('SELECT LAST_INSERT_ID() AS id', { transaction });
    const id = Number(row.id);
    const dogNumber = Number(`200${id}`);
    if (!Number.isSafeInteger(dogNumber) || dogNumber > 2147483647) throw new Error('Dog number exceeds the existing column limit.');
    await sequelize.query('UPDATE dtm_dogs SET dogid = :dogNumber WHERE id = :id', { replacements: { dogNumber, id }, transaction });
    await sequelize.query('UPDATE dtm_user SET dogs_count = COALESCE(dogs_count, 0) + 1 WHERE id = :ownerId', { replacements: { ownerId: input.owner_id }, transaction });
    await dogLog({ id, ownerId: input.owner_id, action: 'CREATE', summary: 'Admin created dog draft',
      changes: { name: input.name, draft: 1, isactive: 0 }, adminId: actor.id, transaction });
    /* BUG-2827 - isactive 0: the app ignores `draft` and the waiver when it decides what is bookable (buildBookableDogWhere),
       so a dog made here is switched off until the owner, or an admin, switches it on. */
    return { status: '1', code: 201, type: 'dog_created', message: 'Dog draft created, switched off. It cannot be booked until it is switched on.', data: { id, dogid: dogNumber } };
  });
  if (result.status === '1') await log.writeActivity({ user: actor.user, logType: 'dog_create', description: `Admin ${actor.id} created dog draft #${result.data.id}.`, newData: { dog_id: result.data.id, owner_id: input.owner_id } });
  return result;
};

const remove = async (id, actor) => {
  const result = await sequelize.transaction(async (transaction) => {
    const [rows] = await sequelize.query('SELECT id, userid, name, dog_image_url FROM dtm_dogs WHERE id = :id FOR UPDATE', { replacements: { id }, transaction });
    const dog = rows[0];
    if (!dog) return fail(404, 'dog_not_found', 'That dog does not exist.');
    const [bookings] = await sequelize.query(pendingBookingSql, { replacements: { dogId: id, ownerId: dog.userid }, transaction });
    if (bookings.length) return fail(409, 'dog_has_booking', 'This dog is part of an upcoming booking and cannot be deleted.');
    await dogLog({ id, ownerId: dog.userid, action: 'DELETE', summary: 'Admin deleted dog profile',
      changes: { name: dog.name }, adminId: actor.id, transaction });
    await sequelize.query('DELETE FROM dtm_dogs WHERE id = :id', { replacements: { id }, transaction });
    return ok('Dog deleted. No message was sent.', 'dog_deleted', { id, owner_id: dog.userid, photo: dog.dog_image_url });
  });
  if (result.status !== '1') return result;
  const photos = await s3.deletePhotos([result.data.photo], `${result.data.owner_id}/dog`);
  await log.writeActivity({ user: actor.user, logType: 'dog_delete', description: `Admin ${actor.id} deleted dog #${id}.`, newData: { dog_id: id, owner_id: result.data.owner_id } });
  return ok('Dog deleted. No message was sent.', 'dog_deleted', { id, photos_removed: photos.removed.length, photos_note: photos.skipped || photos.error || null });
};
module.exports = { create, remove };
