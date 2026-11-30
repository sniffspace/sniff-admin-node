// Changing a review - hide / show, edit, delete - for every kind, each with the
// app's own follow-up (sniff-node reviewSummary.service recalculateReviewSummary):
//   space review (1): space avg_rating / total_review, and the host's
//                     dtm_user.space_avg_rating + total_review (mirrored to Laravel);
//   dog review   (0): the dog's avg_rating / total_review, and its owner's
//                     dtm_user.dog_avg_rating + total_review (mirrored to Laravel);
//   guest review (2): no figure anywhere (the app keeps none), so nothing to recount.
// Only status '1' reviews count; average = round(sum / count, 1). All of it runs
// under the app's lock "review-summary:<type>:<target>", so an admin change and a
// guest's or host's review never write over each other.
//
// A change is compare-and-set on what was read, so an edit by the reviewer in
// between is never overwritten. Every change is logged in the site log (dtm_log,
// filed under the space number) and, when the review belongs to a space, in that
// space's own log with the full before / after. Nothing is sent to anyone.
const { isoOrNull } = require("../../helpers/db-date.helper");
const { sequelize } = require("../../bootstrap/database");
const { withNamedLock } = require("../../helpers/lock.helper");
const { toDisplayText } = require("../../helpers/storedText.helper");
const laravel = require("../../services/laravel.service");
const log = require("../../helpers/log.helper");
const { writeSpaceLog } = require("../spaces/spaces.manage");
const { queries, KIND_OF_TYPE } = require("./reviews.queries");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });

const BUSY = "This rating is being updated right now. Try again in a moment.";
const KIND_WORD = Object.freeze({ space: "space review", guest: "review of a guest", dog: "review of a dog" });
const lockKey = (r) => (Number(r.review_type) === 2 ? `review-admin:2:${r.id}` : `review-summary:${Number(r.review_type)}:${Number(r.space_dog_id)}`);

const average = async (where, params) => {
  const [[row]] = await sequelize.query(`SELECT COUNT(*) AS n, COALESCE(SUM(rattings), 0) AS total FROM dtm_review WHERE ${where} AND status = '1'`, { replacements: params });
  const n = Number(row.n || 0);
  return { n, avg: n ? Number((Number(row.total) / n).toFixed(1)) : null };
};

/** The app's recalc for the review's target and its owner. Returns the new figures, or null for a guest review. */
const recalculate = async (type, targetId) => {
  type = Number(type);
  if (type === 2) return null;
  const table = type === 1 ? "dtm_spaces" : "dtm_dogs";
  const target = await average("review_type = :type AND space_dog_id = :targetId", { type, targetId });
  await sequelize.query(`UPDATE ${table} SET avg_rating = :avg, total_review = :n WHERE id = :targetId`, { replacements: { avg: target.avg ?? 0, n: target.n, targetId } });
  const [[owner]] = await sequelize.query(`SELECT userid FROM ${table} WHERE id = :targetId`, { replacements: { targetId } });
  const ownerId = Number((owner && owner.userid) || 0);
  let host = null;
  if (ownerId) {
    const mine = await average("space_dog_owner_id = :ownerId AND review_type = :type", { ownerId, type });
    const column = type === 1 ? "space_avg_rating" : "dog_avg_rating";
    await sequelize.query(`UPDATE dtm_user SET ${column} = :avg, total_review = :n WHERE id = :ownerId`, { replacements: { avg: mine.avg, n: mine.n, ownerId } });
    host = { id: ownerId, column, avg: mine.avg, total_review: mine.n };
  }
  return { avg_rating: target.avg ?? 0, total_review: target.n, owner: host };
};

/* The owner's figures into Laravel's copy too (best effort, as the app does). */
const mirrorOwner = async (figures, warnings) => {
  if (!figures || !figures.owner) return;
  const o = figures.owner;
  /* A float column cannot take "no rating" as text, so an empty rating is left out and only the count goes. */
  const answer = await laravel.updateUserStatus(o.id, { ...(o.avg === null ? {} : { [o.column]: o.avg }), total_review: o.total_review });
  if (!answer.ok) {
    console.error(`[reviews] Laravel rating mirror did not confirm for user ${o.id}: ${answer.reason}`);
    warnings.push("sign-in service copy of the rating");
  }
};

const ratingText = (r, f) => {
  if (!f) return "";
  const what = Number(r.review_type) === 1 ? "space's" : "dog's";
  return f.total_review ? ` The ${what} rating is now ${f.avg_rating.toFixed(1)} from ${f.total_review} review${f.total_review === 1 ? "" : "s"}.` : ` The ${what} rating is now empty (no shown reviews).`;
};

const plain = (r) => ({
  review_id: Number(r.id),
  kind: KIND_OF_TYPE[Number(r.review_type)],
  user_id: r.user_id,
  booking_id: r.booking_id,
  space_dog_id: r.space_dog_id,
  rattings: Number(r.rattings),
  review_text: r.review_text,
  display_anonymous: String(r.display_anonymous ?? "0"),
  status: String(r.status),
  created_dt: r.created_dt instanceof Date ? isoOrNull(r.created_dt) : r.created_dt,
});

/* Loads the review (and checks it belongs to the space when the request came from a space page). */
const load = async (reviewId, scopeSpaceId) => {
  const r = await queries.one(reviewId);
  if (!r) return { error: fail(404, "review_not_found", "That review does not exist.") };
  if (scopeSpaceId && Number(r.space_id) !== Number(scopeSpaceId)) return { error: fail(404, "review_not_found", "That review does not belong to this space.") };
  return { r };
};

/* Both logs. The space log only when the review belongs to a space that still exists. */
const writeLogs = async ({ r, actor, action, logType, summary, changes, oldData, newData, warnings }) => {
  let spaceNo = null;
  let spaceName = r.space_name || null;
  if (r.space_id) {
    const [[s]] = await sequelize.query("SELECT space_id, name FROM dtm_spaces WHERE id = :id", { replacements: { id: r.space_id } });
    if (s) {
      spaceNo = s.space_id ? Number(s.space_id) : null;
      spaceName = s.name;
      await writeSpaceLog({ spaceId: Number(r.space_id), admin: actor, action, summary, changes }).catch((error) => {
        console.error(`[reviews] space log not written for review ${r.id}: ${error.message}`);
        warnings.push("space log");
      });
    }
  }
  await log.writeActivity({ user: actor.user, logType, description: summary, oldData, newData, jobId: spaceNo, spaceName });
};

const reasonText = (reason) => (reason ? ` Reason: ${reason}` : "");

/** Hide (status '0') or show again (status '1'). */
const setVisible = async (reviewId, { visible, reason }, actor, scopeSpaceId = null) => {
  const first = await load(reviewId, scopeSpaceId);
  if (first.error) return first.error;
  return withNamedLock(lockKey(first.r), BUSY, async () => {
    const { r, error } = await load(reviewId, scopeSpaceId);
    if (error) return error;
    const wanted = visible ? "1" : "0";
    if (String(r.status) === wanted) return ok(visible ? "This review is already shown." : "This review is already hidden.", "review_visibility", { changed: false, visible });
    const [res] = await sequelize.query("UPDATE dtm_review SET status = :wanted WHERE id = :reviewId AND status = :was", { replacements: { wanted, reviewId, was: String(r.status) } });
    if (Number((res && res.affectedRows) || 0) !== 1) return fail(409, "changed", "This review changed while you were looking. Reload and try again.");
    let figures;
    try {
      figures = await recalculate(r.review_type, r.space_dog_id);
    } catch (e) {
      /* Put it back, so the review and the rating never disagree. */
      await sequelize.query("UPDATE dtm_review SET status = :was WHERE id = :reviewId", { replacements: { was: String(r.status), reviewId } }).catch(() => {});
      throw e;
    }
    const warnings = [];
    await mirrorOwner(figures, warnings);
    const kind = KIND_OF_TYPE[Number(r.review_type)];
    const summary = `${KIND_WORD[kind][0].toUpperCase()}${KIND_WORD[kind].slice(1)} ${reviewId} (${Number(r.rattings)}★) ${visible ? "shown again" : "hidden"} by an admin.${reasonText(reason)}`;
    await writeLogs({
      r,
      actor,
      action: visible ? "REVIEW_SHOWN" : "REVIEW_HIDDEN",
      logType: visible ? "Space Review Shown" : "Space Review Hidden",
      summary,
      changes: [{ old: { review_id: Number(reviewId), status: String(r.status) }, new: { review_id: Number(reviewId), status: wanted, ...(figures ? { avg_rating: figures.avg_rating, total_review: figures.total_review } : {}) } }],
      oldData: { status: String(r.status) },
      newData: { status: wanted, ...(figures ? { avg_rating: figures.avg_rating, total_review: figures.total_review } : {}) },
      warnings,
    });
    return ok(`Review ${visible ? "shown again" : "hidden"}.${ratingText(r, figures)}`, "review_visibility", {
      changed: true,
      visible,
      avg_rating: figures ? figures.avg_rating : null,
      total_review: figures ? figures.total_review : null,
      warnings,
    });
  });
};

/** The app's edit: stars, words, anonymous - then the figures are worked out again. */
const editReview = async (reviewId, body, actor, scopeSpaceId = null) => {
  const first = await load(reviewId, scopeSpaceId);
  if (first.error) return first.error;
  return withNamedLock(lockKey(first.r), BUSY, async () => {
    const { r, error } = await load(reviewId, scopeSpaceId);
    if (error) return error;
    const next = { rattings: body.rating, review_text: body.text, display_anonymous: body.anonymous === undefined ? r.display_anonymous : body.anonymous ? "1" : "0" };
    const same = Number(r.rattings) === next.rattings && toDisplayText(r.review_text) === next.review_text && String(r.display_anonymous ?? "0") === String(next.display_anonymous ?? "0");
    if (same) return ok("Nothing changed, so nothing was saved.", "review_edited", { changed: false });
    const [res] = await sequelize.query(
      `UPDATE dtm_review SET rattings = :rating, review_text = :text, display_anonymous = :anon
       WHERE id = :reviewId AND ROUND(rattings, 2) = ROUND(:wasRating, 2) AND (display_anonymous <=> :wasAnon) AND (review_text <=> :wasText)`,
      {
        replacements: { rating: next.rattings, text: next.review_text, anon: next.display_anonymous, reviewId, wasRating: r.rattings, wasAnon: r.display_anonymous, wasText: r.review_text },
      },
    );
    if (Number((res && res.affectedRows) || 0) !== 1) return fail(409, "changed", "This review changed while you were looking. Reload and try again.");
    let figures;
    try {
      figures = await recalculate(r.review_type, r.space_dog_id);
    } catch (e) {
      await sequelize
        .query("UPDATE dtm_review SET rattings = :a, review_text = :b, display_anonymous = :c WHERE id = :reviewId", {
          replacements: { a: r.rattings, b: r.review_text, c: r.display_anonymous, reviewId },
        })
        .catch(() => {});
      throw e;
    }
    const warnings = [];
    await mirrorOwner(figures, warnings);
    const before = plain(r);
    const after = { ...before, rattings: next.rattings, review_text: next.review_text, display_anonymous: next.display_anonymous };
    const kind = KIND_OF_TYPE[Number(r.review_type)];
    await writeLogs({
      r,
      actor,
      action: "REVIEW_EDITED",
      logType: "Space Review Edited",
      summary: `${KIND_WORD[kind][0].toUpperCase()}${KIND_WORD[kind].slice(1)} ${reviewId} edited by an admin.${reasonText(body.reason)}`,
      changes: [{ old: before, new: after }],
      oldData: before,
      newData: after,
      warnings,
    });
    return ok(`Review saved.${ratingText(r, figures)}`, "review_edited", {
      changed: true,
      avg_rating: figures ? figures.avg_rating : null,
      total_review: figures ? figures.total_review : null,
      warnings,
    });
  });
};

/** Removing a review for good; both logs keep a full copy of it. */
const deleteReview = async (reviewId, { confirm, reason }, actor, scopeSpaceId = null) => {
  if (String(confirm).trim() !== "DELETE") return fail(400, "confirm_mismatch", "Type DELETE to confirm.");
  const first = await load(reviewId, scopeSpaceId);
  if (first.error) return first.error;
  return withNamedLock(lockKey(first.r), BUSY, async () => {
    const { r, error } = await load(reviewId, scopeSpaceId);
    if (error) return error;
    const [res] = await sequelize.query("DELETE FROM dtm_review WHERE id = :reviewId", { replacements: { reviewId } });
    if (Number((res && res.affectedRows) || 0) !== 1) return fail(409, "changed", "This review was already removed. Reload the page.");
    const warnings = [];
    let figures = null;
    try {
      figures = await recalculate(r.review_type, r.space_dog_id);
      await mirrorOwner(figures, warnings);
    } catch (e) {
      /* The review is gone either way; a figure that could not be worked out is reported, the next change fixes it. */
      console.error(`[reviews] rating recalc after deleting review ${reviewId} failed: ${e.message}`);
      warnings.push("rating");
    }
    const before = plain(r);
    const kind = KIND_OF_TYPE[Number(r.review_type)];
    await writeLogs({
      r,
      actor,
      action: "REVIEW_DELETED",
      logType: "Space Review Deleted",
      summary: `${KIND_WORD[kind][0].toUpperCase()}${KIND_WORD[kind].slice(1)} ${reviewId} (${Number(r.rattings)}★) deleted by an admin.${reasonText(reason)}`,
      changes: { old: before },
      oldData: before,
      newData: null,
      warnings,
    });
    return ok(`Review deleted.${ratingText(r, figures)}`, "review_deleted", {
      deleted: true,
      avg_rating: figures ? figures.avg_rating : null,
      total_review: figures ? figures.total_review : null,
      warnings,
    });
  });
};

module.exports = { setVisible, editReview, deleteReview, recalculate, lockKey };
