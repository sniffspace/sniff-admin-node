const express = require('express');
const { requireAdmin, requirePermission } = require('../../middlewares/auth.middleware');
const { validate } = require('../../middlewares/validate.middleware');
const response = require('../../helpers/response.helper');
const v = require('./chat.validator');
const controller = require('./chat.controller');
const { revealed } = controller;

const router = express.Router();
router.use(requireAdmin);
const requireRevealed = (req, res, next) => revealed(req) ? next()
  : response.error(res, 'Enter your access code to change or export conversation data.', 403, 'identity_access_required');

router.get('/options/:kind', requirePermission('chat.view'), validate(v.options, 'query'), controller.options);

router.get('/', requirePermission('chat.view'), validate(v.list, 'query'), controller.list);
router.get('/:id/export', requirePermission('chat.view', 'chat.export'), validate(v.id, 'params'), validate(v.export, 'query'), requireRevealed, controller.exportChat);
router.get('/:id/messages', requirePermission('chat.view'), validate(v.id, 'params'), validate(v.messages, 'query'), controller.messages);
router.get('/:id', requirePermission('chat.view'), validate(v.id, 'params'), controller.one);
router.put('/:id/messages/:messageId', requirePermission('chat.view', 'chat.edit'), validate(v.messageId, 'params'), validate(v.edit), requireRevealed, controller.changeMessage);
router.post('/:id/messages/:messageId/delete', requirePermission('chat.view', 'chat.delete'), validate(v.messageId, 'params'), validate(v.remove), requireRevealed, controller.deleteMessage);

module.exports = router;
