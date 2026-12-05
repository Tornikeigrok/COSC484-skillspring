const express = require('express');
const router = express.Router();
const assignmentController = require('../controllers/assignmentController');
const authMiddleware = require('../middleware/authMiddleware');
const roleMiddleware = require('../middleware/userMiddleware');
const requireVerified = require('../middleware/verifiedMiddleware');
const { createHandler } = require('../utils/handler');
const { ROLE } = require('../constants/authConstants');
const { submitTaskLimiter } = require('../middleware/rateLimiter');
const multer = require('multer');

router.use(authMiddleware);

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 50 * 1024 * 1024 },
});

// Role check and limiter run before multer so rejected requests never read the upload.
// Send a zip in the "file" field, a githubUrl, or both (multipart form or JSON when there is no zip).
router.post('/:id/submissions', roleMiddleware(ROLE.STUDENT), requireVerified, submitTaskLimiter, upload.single('file'), createHandler(
    (req) => {
        const body = req.body || {};
        return {
            userId: req.user.userId,
            assignmentId: req.params.id,
            file: req.file,
            notes: body.notes,
            githubUrl: body.githubUrl,
        };
    },
    assignmentController.submitWork,
));

// Owner and the assigned student, the service decides which
router.get('/:id/submissions', createHandler(
    (req) => ({
        userId: req.user.userId,
        role: req.user.role,
        assignmentId: req.params.id,
    }),
    assignmentController.getSubmissions,
));

router.post('/:id/rating', roleMiddleware(ROLE.COMPANY), createHandler(
    (req) => {
        const body = req.body || {};
        return {
            userId: req.user.userId,
            assignmentId: req.params.id,
            rating: body.rating,
            comment: body.comment,
        };
    },
    assignmentController.rateStudent,
));

module.exports = router;
