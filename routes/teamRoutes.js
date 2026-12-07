const express = require('express');
const router = express.Router();
const protect = require('../middleware/protectMiddleware');
const tenantMiddleware = require('../middleware/tenantMiddleware');
const authorize = require('../middleware/authorize');
const validate = require('../middleware/validateMiddleware');
const { teamMemberCreateSchema, teamMemberRoleSchema } = require('../validations/teamValidation');
const {
    listTeamMembers,
    addTeamMember,
    updateTeamMemberRole,
    removeTeamMember,
} = require('../controllers/teamController');

// كل مسارات الفريق: لازم توكن + شركة + دور admin
router.use(protect, tenantMiddleware, authorize('admin'));

router.get('/', listTeamMembers);
router.post('/', validate(teamMemberCreateSchema), addTeamMember);
router.put('/:id/role', validate(teamMemberRoleSchema), updateTeamMemberRole);
router.delete('/:id', removeTeamMember);

module.exports = router;
