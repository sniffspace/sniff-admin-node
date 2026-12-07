const express = require("express");
const response = require("../../helpers/response.helper");
const { validate } = require("../../middlewares/validate.middleware");
const { requireAdmin, requirePermission, requireAnyPermission } = require("../../middlewares/auth.middleware");
const editValidator = require("./spaces.edit.validator");
const multer = require("multer");
const v = require("./spaces.validator");
const couponsValidator = require("../coupons/coupons.validator");
const controller = require("./spaces.controller");

/* One photo per request, held in memory only long enough to resize it (the app's single-photo upload). */
const PHOTO_MAX_BYTES = 15 * 1024 * 1024;
const onePhoto = (req, res, next) =>
  multer({ storage: multer.memoryStorage(), limits: { fileSize: PHOTO_MAX_BYTES, files: 1 } }).single("photo")(req, res, (error) => {
    if (!error) return next();
    const message = error.code === "LIMIT_FILE_SIZE" ? "That photo is larger than 15 MB. Please choose a smaller one." : "Please send one photo in the “photo” field.";
    return response.error(res, message, 400, "photo");
  });

const router = express.Router();
router.use(requireAdmin);

router.get("/", requirePermission("spaces.view"), validate(v.list, "query"), controller.list);

/* CSV of exactly what the list's filters and search match; checked first, then streamed. */
router.get("/export.csv", requirePermission("spaces.export"), validate(v.exportQuery, "query"), controller.exportCsv);

/* Where a postcode is, from the site's own postcode table - for the edit form's "Place from postcode". */
router.get("/postcode-place", requirePermission("spaces.edit"), validate(v.postcodeQuery, "query"), controller.placeFromPostcode);
/* This is the browser-restricted Maps JavaScript key. It is intentionally returned to authorised map viewers and space editors. */
router.get('/map-config', requireAnyPermission('spaces.edit', 'dashboard.view'), controller.mapConfig);
router.get("/new", requirePermission("spaces.edit"), controller.newData);
router.get("/new/owners", requirePermission("spaces.edit"), validate(couponsValidator.options, "query"), controller.newOwners);
router.post("/", requirePermission("spaces.edit"), validate(editValidator.create), controller.create);
router.post("/new/photos/:ownerId", requirePermission("spaces.edit"), validate(v.ownerParam, "params"), onePhoto, controller.uploadNewPhoto);

/* Space logs (myAdmin's space_log page): the site log's space entries. Declared before /:id. */
router.get("/logs", requirePermission("spaces.view"), validate(v.logs, "query"), controller.logs);

router.get("/:id", requirePermission("spaces.view"), validate(v.idParam, "params"), controller.getOne);

/* Edit: the stored values with the app's choices, the save, and one-photo uploads stored on Save. */
router.get("/:id/edit", requirePermission("spaces.edit"), validate(v.idParam, "params"), controller.editData);
/* The form is checked inside the save, against the stored row: a field left as stored is never refused. */
const formBody = (req, res, next) => (req.body && typeof req.body === "object" && !Array.isArray(req.body) ? next() : response.error(res, "Please check the form.", 400, "validation"));
router.put("/:id", requirePermission("spaces.edit"), validate(v.idParam, "params"), formBody, controller.update);
router.post("/:id/photos", requirePermission("spaces.edit"), validate(v.idParam, "params"), onePhoto, controller.uploadPhoto);

/* Reviews: read with the space (spaces.view); changing one needs reviews.edit, the same right as on the Reviews page. */
router.get("/:id/reviews", requirePermission("spaces.view"), validate(v.idParam, "params"), validate(v.reviews, "query"), controller.showReviews);
router.patch("/:id/reviews/:reviewId", requirePermission("reviews.edit"), validate(v.reviewParams, "params"), validate(v.reviewVisibility), controller.setVisible);

router.put("/:id/reviews/:reviewId", requirePermission("reviews.edit"), validate(v.reviewParams, "params"), validate(v.reviewEdit), controller.editReview);
router.post("/:id/reviews/:reviewId/delete", requirePermission("reviews.edit"), validate(v.reviewParams, "params"), validate(v.reviewDelete), controller.deleteReview);

router.get("/:id/history", requirePermission("spaces.view"), validate(v.idParam, "params"), validate(v.history, "query"), controller.showHistory);

/* The calendar: read with the space; saving it is its own right (myAdmin's display_calender / update_calender). */
router.get("/:id/calendar", requirePermission("spaces.view"), validate(v.idParam, "params"), validate(v.calendarView, "query"), controller.showCalendar);
router.get("/:id/calendar/blocks", requirePermission("spaces.view"), validate(v.idParam, "params"), validate(v.blockQuery, "query"), controller.calendarBlocks);
router.post("/:id/calendar/blocks/preview", requirePermission("spaces.calendar"), validate(v.idParam, "params"), validate(v.blockQuery, "query"), validate(v.blockDraft), controller.calendarBlocks);
router.get("/:id/calendar/bookings", requirePermission("spaces.view"), validate(v.idParam, "params"), validate(v.spaceBookings, "query"), controller.calendarBookings);
router.get("/:id/calendar/month", requirePermission("spaces.view"), validate(v.idParam, "params"), validate(v.month, "query"), controller.calendarMonth);
router.put("/:id/calendar", requirePermission("spaces.calendar"), validate(v.idParam, "params"), formBody, controller.saveCalendar);

router.patch("/:id/status", requirePermission("spaces.edit"), validate(v.idParam, "params"), validate(v.status), controller.setActive);

/* Delete: the check first (what would happen), then the delete with the typed space number. */
router.get("/:id/deletion", requirePermission("spaces.delete"), validate(v.idParam, "params"), controller.deletionPreview);
router.post("/:id/delete", requirePermission("spaces.delete"), validate(v.idParam, "params"), validate(v.deleteBody), controller.deleteSpace);

module.exports = router;
