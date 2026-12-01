const express = require('express');
const router = express.Router();
const studentController = require('../controllers/studentController');
const authMiddleware = require('../middleware/authMiddleware');
const roleMiddleware = require('../middleware/userMiddleware');
const { createHandler } = require('../utils/handler');
const { ROLE } = require('../constants/authConstants');

// A student's public profile, only companies look at it (the student's own page is /api/student/profile)
router.use(authMiddleware, roleMiddleware(ROLE.COMPANY));

router.get('/:id', createHandler(
    (req) => ({ studentId: req.params.id }),
    studentController.publicProfile,
));

module.exports = router;
