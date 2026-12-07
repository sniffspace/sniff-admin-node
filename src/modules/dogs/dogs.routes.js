/** Dogs are read from the existing dtm_dogs table. The existing admin identity
 * access code controls owner contact details. These routes never send mail/SMS/push. */
const express = require('express');
const multer = require('multer');
const response = require('../../helpers/response.helper');
const { validate } = require('../../middlewares/validate.middleware');
const { requireAdmin, requirePermission } = require('../../middlewares/auth.middleware');
const v = require('./dogs.validator');
const dogPhoto = require('./dogs.photo');
const controller = require('./dogs.controller');
const router = express.Router();
const onePhoto = (req, res, next) => multer({ storage: multer.memoryStorage(), limits: { fileSize: dogPhoto.MAX_BYTES, files: 1 },
  fileFilter: (_request, file, done) => done(null, dogPhoto.allowed(file)) }).single('photo')(req, res, (error) => {
  if (error) return response.error(res, error.code === 'LIMIT_FILE_SIZE' ? 'Photo must be 10 MB or less.' : 'Please send one photo in the photo field.', 400, 'photo');
  if (req.is('multipart/form-data')) {
    if (!req.file) return response.error(res, 'Only JPG, PNG or WEBP images are allowed.', 400, 'photo');
    try { req.body = JSON.parse(req.body.data); }
    catch { return response.error(res, 'Please check the dog form.', 400, 'validation'); }
  }
  return next();
});
router.use(requireAdmin);
/**
 * @swagger
 * /api/dogs:
 *   get:
 *     summary: List dogs with filters and dog, owner or exact booking-number search
 *     description: Search matches dog name, dog ID, dog number, owner ID, owner first name and exact booking number or numeric booking row ID. Real owner surname, email and mobile matches are available only while the admin identity access window is open. Count, pages and CSV export use the same filters.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: search, schema: { type: string, maxLength: 100 } }
 *       - { in: query, name: sort, description: Every list column sorts on the server. Empty values go last in both directions and every order ends on the dog ID., schema: { type: string, enum: [id, name, breed, owner, gender, size, vaccination, created, status] } }
 *       - { in: query, name: order, schema: { type: string, enum: [asc, desc] } }
 *       - { in: query, name: state, description: The status on the dog's badge - the same SQL expression the list shows and the status sort uses., schema: { type: string, enum: [active, vaccination, suspended, review, inactive, draft] } }
 *     responses:
 *       200: { description: Paginated dogs with masked or access-gated owner details; each row carries `state`, its status key }
 *       400: { description: Invalid filters }
 *       401: { description: Sign-in required }
 *       403: { description: Permission required }
 */
router.get('/', requirePermission('dogs.view'), validate(v.list, 'query'), controller.list);
router.get('/options', requirePermission('dogs.view'), controller.options);
router.get('/export.csv', requirePermission('dogs.export'), validate(v.list, 'query'), controller.exportCsv);
router.post('/', requirePermission('dogs.edit'), validate(v.create), controller.create);
/**
 * @swagger
 * /api/dogs/{id}/history:
 *   get:
 *     summary: Read a dog's recorded activity with exact pagination
 *     description: Requires dogs.view. Page and per_page select the requested slice.
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: integer, minimum: 1 } }
 *     responses:
 *       200: { description: Recorded events for this dog }
 *       400: { description: Invalid dog or page }
 *       401: { description: Sign-in required }
 *       403: { description: Dogs access required }
 *       404: { description: Dog not found }
 */
router.get('/:id/history', requirePermission('dogs.view'), validate(v.idParam, 'params'), validate(v.history, 'query'), controller.history);
router.get('/:id', requirePermission('dogs.view'), validate(v.idParam, 'params'), controller.one);
router.patch('/:id/status', requirePermission('dogs.edit'), validate(v.idParam, 'params'), validate(v.status), controller.setStatus);
/**
 * @swagger
 * /api/dogs/{id}:
 *   put:
 *     summary: Save an admin dog edit, optionally replacing its photo
 *     description: Requires dogs.edit. JSON body uses the dog edit fields. Multipart uses a JSON `data` field and one `photo` file (JPG, PNG or WEBP, maximum 10 MB). The image is re-encoded, saved under the owner's dog S3 folder, and old owned objects are cleaned after the database save.
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: integer } }]
 *     responses:
 *       200: { description: Dog profile saved }
 *       400: { description: Invalid form or photo }
 *       401: { description: Sign-in required }
 *       403: { description: Permission required }
 *       404: { description: Dog not found }
 *       422: { description: Dog field validation failed }
 *       503: { description: Photo storage unavailable }
 */
router.put('/:id', requirePermission('dogs.edit'), validate(v.idParam, 'params'), onePhoto, validate(v.edit), controller.edit);
router.post('/:id/delete', requirePermission('dogs.delete'), validate(v.idParam, 'params'), validate(v.remove), controller.remove);
module.exports = router;
