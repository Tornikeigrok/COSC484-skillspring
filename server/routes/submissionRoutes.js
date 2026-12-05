const express = require('express');
const router = express.Router();
const submissionController = require('../controllers/submissionController');
const authMiddleware = require('../middleware/authMiddleware');
const roleMiddleware = require('../middleware/userMiddleware');
const { createHandler } = require('../utils/handler');
const { ROLE } = require('../constants/authConstants');

router.use(authMiddleware, roleMiddleware(ROLE.COMPANY));

router.post('/:id/review', createHandler(
    (req) => {
        const body = req.body || {};
        return {
            userId: req.user.userId,
            submissionId: req.params.id,
            verdict: body.verdict,
            feedback: body.feedback,
            functionality: body.functionality,
            quality: body.quality,
            documentation: body.documentation,
            communication: body.communication,
        };
    },
    submissionController.reviewSubmission,
));

module.exports = router;
