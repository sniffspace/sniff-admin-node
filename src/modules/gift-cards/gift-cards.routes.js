const express = require('express');
const { requireAdmin, requirePermission } = require('../../middlewares/auth.middleware');
const { validate } = require('../../middlewares/validate.middleware');
const response = require('../../helpers/response.helper');
const v = require('./gift-cards.validator');
const controller = require('./gift-cards.controller');
const { revealed } = controller;

const router = express.Router();
router.use(requireAdmin);
const requireRevealed = (req, res, next) => revealed(req) ? next() : response.error(res, 'Enter your access code to edit gift card details.', 403, 'identity_access_required');

router.get('/', requirePermission('discounts.view'), validate(v.list, 'query'), controller.list);
router.get('/:id', requirePermission('discounts.view'), validate(v.id, 'params'), validate(v.detail, 'query'), controller.one);
router.post('/', requirePermission('discounts.edit'), validate(v.create), controller.create);
router.put('/:id', requirePermission('discounts.edit'), requireRevealed, validate(v.id, 'params'), validate(v.edit), controller.edit);
router.post('/:id/delete', requirePermission('gift_cards.delete'), validate(v.id, 'params'), validate(v.remove), controller.remove);

module.exports = router;
