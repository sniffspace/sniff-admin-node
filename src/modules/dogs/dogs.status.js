// Admin-only dog status action. No mail, SMS, push, OTP or outbox calls.
const { sequelize } = require('../../bootstrap/database');
const { utcNow, siteNow } = require('../../helpers/clock.helper');
const log = require('../../helpers/log.helper');
const s3 = require('../../services/s3.service');
const dogPhoto = require('./dogs.photo');
const { ok, fail } = require('./dogs.helper');
const { restrictedWords, wordList, RESTRICTED_NAME_WORDS, RESTRICTED_NAME_EXCEPT, RESTRICTED_FREE_TEXT_WORDS } = require('../customers/customers.edit');

const EDIT_COLUMNS = Object.freeze(['name', 'breed', 'description', 'birthdate', 'vaccinationdate', 'gender', 'size', 'weight', 'desexed', 'socialisation', 'energylevel', 'training_level', 'behaviourtraits', 'favouriteactivities']);
const REMINDER_COLUMNS = Object.freeze(['vaccination_1m_reminder_sent_at', 'vaccination_2d_reminder_sent_at', 'vaccination_7d_push_sent_at', 'vaccination_1d_push_sent_at',
  'vaccination_2d_after_push_sent_at', 'vaccination_suspend_email_sent_at', 'vaccination_suspend_sms_sent_at', 'vaccination_suspend_push_sent_at', 'vaccination_suspend_admin_sent_at']);
const namePattern = /^[A-Za-z0-9À-ÖØ-öø-ÿ'’. \-()/,"“”&!@`]+$/;
const breedPattern = /^[A-Za-zÀ-ÖØ-öø-ÿ'’. -]+$/;
const dayKey = (value) => value instanceof Date ? value.toISOString().slice(0, 10) : value == null ? '' : String(value).slice(0, 10);
const normal = (value) => value === '' ? null : value;
const REQUIRED_MESSAGES = Object.freeze({
  birthdate: "Please select the dog's birthdate.", gender: "Please select the dog's gender.",
  vaccinationdate: 'Please select the vaccination due date.', size: 'Please select the size of your dog.',
});
const arrayValue = (value) => { try { return Array.isArray(value) ? value : JSON.parse(value || '[]'); } catch { return []; } };

/**
 * The new system's own rule and words for a changed dog field (owner, 3 Dec 2026: validation and blocked words
 * as in the new system): sniff-node's createDogSchema checks, in its order, plus the app form's own
 * minimums (breed 3, description 6). An unchanged old value is never checked, so legacy dogs stay editable.
 *
 * @param {string} key - The dtm_dogs column being changed.
 * @param {*} value - Its new value.
 * @returns {string|null} The message to show under the field, or null when the value is allowed.
 */
const strictChangeError = (key, value) => {
  // Only a changed value is checked, so an empty value here was emptied by this edit (a legacy dog that never had
  // one is unchanged and stays editable). The app requires these four, in these words (sniff-node createDogSchema).
  if (Object.hasOwn(REQUIRED_MESSAGES, key) && (value == null || value === '')) return REQUIRED_MESSAGES[key];
  if (key === 'name') {
    if (!value) return 'Please enter the dog name.';
    if (value.length > 15) return 'Maximum 15 characters allowed for dog name';
    if (!namePattern.test(value)) return 'Dog name can only contain letters, numbers, spaces and common name punctuation';
    if ((value.match(/['’.-]/g) || []).length > 2) return "Dog name can contain at most 2 of the special characters ' ’ - .";
    const words = restrictedWords(value, RESTRICTED_NAME_WORDS, RESTRICTED_NAME_EXCEPT);
    if (words.length) return `“${wordList(words)}” is not allowed in a name. Please use your real name.`;
  }
  if (key === 'breed' && value) {
    if (value.length < 3) return 'Minimum 3 characters required';
    if (value.length > 22) return 'Maximum 22 characters allowed for breed';
    if (!breedPattern.test(value)) return "Breed can only contain letters, spaces and ' - . characters";
  }
  if (key === 'description' && value) {
    if (value.length < 6) return 'Minimum 6 characters required';
    if (value.length > 2000) return 'Maximum 2000 characters allowed for description';
  }
  if ((key === 'breed' || key === 'description') && value) {
    const words = restrictedWords(value, RESTRICTED_FREE_TEXT_WORDS);
    if (words.length) return `“${wordList(words)}” is not allowed here. Please use different wording.`;
  }
  if (key === 'weight' && value != null && value > 200) return 'Weight cannot exceed 200 kg.';
  /* The app's date rules (sniff-react dynamic-json-form getDateRule): a date of birth is a past day (today is refused),
     a changed vaccination due date is a day after today. */
  if (key === 'birthdate' && value && dayKey(value) >= siteNow().slice(0, 10)) return 'Date of birth must be a past date';
  if (key === 'vaccinationdate' && value && dayKey(value) <= siteNow().slice(0, 10)) return 'Vaccination due date must be a future date';
  return null;
};

/** Changed fields only. Old long dog names and descriptions remain intact on unrelated edits. */
const edit = async (id, input, actor, file) => {
  const uploaded = file ? await dogPhoto.upload(id, file) : null;
  if (uploaded && uploaded.status !== '1') return uploaded;
  let result;
  let previousPhoto;
  try {
  result = await sequelize.transaction(async (transaction) => {
    const [rows] = await sequelize.query('SELECT * FROM dtm_dogs WHERE id = :id FOR UPDATE', { replacements: { id }, transaction });
    const dog = rows[0];
    if (!dog) return fail(404, 'dog_not_found', 'That dog does not exist.');
    if (uploaded && Number(uploaded.data.ownerId) !== Number(dog.userid))
      return fail(409, 'dog_owner_changed', 'The dog owner changed while saving. Please reload the page.');
    if (uploaded) previousPhoto = dog.dog_image_url;
    const changes = {};
    const params = { id, ownerId: dog.userid, updated: utcNow() };
    for (const key of EDIT_COLUMNS) {
      if (!Object.hasOwn(input, key)) continue;
      let next = normal(input[key]);
      const previous = dog[key];
      if (key === 'behaviourtraits' || key === 'favouriteactivities') {
        if (JSON.stringify(arrayValue(previous)) === JSON.stringify(next)) continue;
        next = JSON.stringify(next);
      } else if (key === 'birthdate' || key === 'vaccinationdate') {
        if (dayKey(previous) === dayKey(next)) continue;
      } else if (key === 'desexed') {
        next = next ? 1 : 0;
        if (Number(previous || 0) === next) continue;
      } else if (String(previous ?? '') === String(next ?? '')) continue;
      // The validator trims what is sent, so a stored value with stray spaces comes back trimmed: still unchanged,
      // and an untouched legacy value is never checked against today's rules.
      else if (typeof previous === 'string' && typeof next === 'string' && previous.trim() === next) continue;
      const error = strictChangeError(key, next);
      // The field is named, so the form shows the message under it (owner, 3 Dec 2026).
      if (error) return { ...fail(422, 'dog_validation', error), data: { field: key } };
      changes[key] = { from: previous, to: next };
      params[key] = next;
    }
    /* Status on the edit form, as in myAdmin's dog edit (owner, 3 Dec 2026): switched on or off in the same save,
       with the same upcoming-booking guard as the Deactivate button. */
    if (Object.hasOwn(input, 'active') && (Number(dog.isactive) === 1) !== input.active) {
      if (!input.active) {
        const [bookings] = await sequelize.query(pendingBookingSql, { replacements: { dogId: id, ownerId: dog.userid }, transaction });
        if (bookings.length) return { ...fail(409, 'dog_has_booking', 'This dog is part of an upcoming booking and cannot be deactivated.'), data: { field: 'active' } };
      }
      changes.isactive = { from: Number(dog.isactive) === 1 ? 1 : 0, to: input.active ? 1 : 0 };
      params.isactive = input.active ? 1 : 0;
    }
    /* Suspension (myAdmin's "Profile status": Suspend / Resume). A choice made on the form wins; without one, a changed
       vaccination date decides it, as in the app (a date before today suspends). */
    const dateChanged = Object.hasOwn(changes, 'vaccinationdate');
    if (Object.hasOwn(input, 'suspended') || dateChanged) {
      const due = dayKey(dateChanged ? params.vaccinationdate : dog.vaccinationdate);
      const next = Object.hasOwn(input, 'suspended') ? (input.suspended ? '1' : '0') : (due && due < siteNow().slice(0, 10) ? '1' : '0');
      if (String(dog.suspend ?? '') !== next) {
        changes.suspend = { from: dog.suspend, to: next };
        params.suspend = next;
      }
    }
    if (uploaded) {
      changes.dog_image_url = { from: dog.dog_image_url, to: uploaded.data.value };
      params.dog_image_url = uploaded.data.value;
    }
    if (!Object.keys(changes).length) return ok('Dog profile is already up to date.', 'dog_saved', { id, changed: false });
    // Every SQL column comes only from the frozen allowlist above.
    const assignments = Object.keys(params).filter((k) => EDIT_COLUMNS.includes(k)).map((k) => `${k} = :${k}`);
    if (uploaded) assignments.push('dog_image_url = :dog_image_url');
    if (Object.hasOwn(params, 'isactive')) assignments.push('isactive = :isactive');
    if (Object.hasOwn(params, 'suspend')) assignments.push('suspend = :suspend');
    /* Only a new vaccination date starts a new reminder cycle. A manual Suspend/Resume keeps the stamps, so a reminder
       already sent for the same date can never go out twice. */
    if (dateChanged) for (const column of REMINDER_COLUMNS) assignments.push(`${column} = NULL`);
    await sequelize.query(`UPDATE dtm_dogs SET ${assignments.join(', ')}, updated_by = :ownerId, updated_date = :updated WHERE id = :id`, { replacements: params, transaction });
    await sequelize.query(`INSERT INTO dtm_dog_logs (dog_id, user_id, actor_role, action, summary, changes, metadata, createdAt)
      VALUES (:id, :ownerId, 'system', 'UPDATE', :summary, :changes, :metadata, :created)`, {
      replacements: { id, ownerId: dog.userid, summary: 'Admin edited dog profile', changes: JSON.stringify(changes),
        metadata: JSON.stringify({ admin_id: actor.id }), created: utcNow() }, transaction,
    });
    return ok('Dog profile saved. No message was sent.', 'dog_saved', { id, changed: true });
  });
  } catch (error) {
    if (uploaded) await s3.deletePhotos([uploaded.data.value], `${uploaded.data.ownerId}/dog`);
    throw error;
  }
  if (uploaded) {
    if (result.status !== '1') await s3.deletePhotos([uploaded.data.value], `${uploaded.data.ownerId}/dog`);
    else await s3.deletePhotos([previousPhoto], `${uploaded.data.ownerId}/dog`);
  }
  if (result.status === '1' && result.data.changed) await log.writeActivity({ user: actor.user, logType: 'dog_edit', description: `Admin ${actor.id} edited dog #${id}.`, newData: { dog_id: id } });
  return result;
};

const pendingBookingSql = `SELECT b.id FROM dtm_booking_dog bd JOIN dtm_booking b
  ON (b.id = bd.booking_id OR b.booking_id = bd.booking_id)
  WHERE bd.dog_id = :dogId AND b.user_id = :ownerId
  AND b.booking_status = '1' AND COALESCE(b.is_deleted, 0) = 0 LIMIT 1`;

const status = async (id, active, actor) => {
  const result = await sequelize.transaction(async (transaction) => {
    const [rows] = await sequelize.query('SELECT id, userid, name, isactive FROM dtm_dogs WHERE id = :id FOR UPDATE', { replacements: { id }, transaction });
    const dog = rows[0];
    if (!dog) return fail(404, 'dog_not_found', 'That dog does not exist.');
    const before = Number(dog.isactive) === 1;
    if (before === active) return ok('Dog status is already up to date.', 'dog_status', { id, active, changed: false });
    if (!active) {
      const [bookings] = await sequelize.query(pendingBookingSql, { replacements: { dogId: id, ownerId: dog.userid }, transaction });
      if (bookings.length) return fail(409, 'dog_has_booking', 'This dog is part of an upcoming booking and cannot be deactivated.');
    }
    await sequelize.query('UPDATE dtm_dogs SET isactive = :active, updated_by = :ownerId, updated_date = :updated WHERE id = :id', {
      replacements: { id, active: active ? 1 : 0, ownerId: dog.userid, updated: utcNow() }, transaction,
    });
    await sequelize.query(`INSERT INTO dtm_dog_logs (dog_id, user_id, actor_role, action, summary, changes, metadata, createdAt)
      VALUES (:id, :ownerId, 'system', 'UPDATE', :summary, :changes, :metadata, :created)`, {
      replacements: { id, ownerId: dog.userid, summary: `Admin ${active ? 'activated' : 'deactivated'} dog profile`,
        changes: JSON.stringify({ isactive: { from: before ? 1 : 0, to: active ? 1 : 0 } }),
        metadata: JSON.stringify({ admin_id: actor.id }), created: utcNow() }, transaction,
    });
    return ok(active ? 'Dog activated.' : 'Dog deactivated.', 'dog_status', { id, active, changed: true });
  });
  if (result.status === '1' && result.data.changed) {
    await log.writeActivity({ user: actor.user, logType: 'dog_status', description: `Admin ${actor.id} ${active ? 'activated' : 'deactivated'} dog #${id}.`,
      newData: { dog_id: id, active }, oldData: { dog_id: id, active: !active } });
  }
  return result;
};
module.exports = { status, edit, pendingBookingSql, strictChangeError };
