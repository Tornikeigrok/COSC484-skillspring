const express = require('express');
const router = express.Router();
const taskController = require('../controllers/taskController');
const proposalController = require('../controllers/proposalController');
const authMiddleware = require('../middleware/authMiddleware');
const { createHandler } = require('../utils/handler');
const roleMiddleware = require('../middleware/userMiddleware');
const requireVerified = require('../middleware/verifiedMiddleware');
const { ROLE } = require('../constants/authConstants');
const { submitTaskLimiter, taskAssetLimiter } = require('../middleware/rateLimiter');
const multer = require('multer');

// Everything under /api/tasks needs a valid login (students and companies, each sees what they are allowed to).
router.use(authMiddleware);

router.get('/', createHandler(
    (req) => ({
        userId: req.user.userId,
        role: req.user.role,
        task_type: req.query.task_type,
        difficulty: req.query.difficulty,
        status: req.query.status,
    }),
    taskController.getTasks,
));

router.get('/:id', createHandler(
    (req) => ({
        userId: req.user.userId,
        role: req.user.role,
        taskId: req.params.id,
    }),
    taskController.getTask,
));

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 50 * 1024 * 1024 },
});

// Role check and limiter run before multer so rejected requests never read the upload
router.post('/:id/submit', roleMiddleware(ROLE.STUDENT), submitTaskLimiter, upload.single('file'), createHandler(
    (req) => ({
        userId: req.user.userId,
        taskId: req.params.id,
        file: req.file,
        notes: req.body?.notes,
    }),
    taskController.submitTask,
));

// Owner edits the task while it is open
router.patch('/:id', roleMiddleware(ROLE.COMPANY), createHandler(
    (req) => {
        const body = req.body || {};
        return {
            userId: req.user.userId,
            taskId: req.params.id,
            title: body.title,
            description: body.description,
            task_type: body.task_type,
            difficulty: body.difficulty,
            estimated_hours: body.estimated_hours,
            deadline: body.deadline,
        };
    },
    taskController.updateTask,
));

// Owner closes or cancels the task
router.patch('/:id/status', roleMiddleware(ROLE.COMPANY), createHandler(
    (req) => ({
        userId: req.user.userId,
        taskId: req.params.id,
        status: (req.body || {}).status,
    }),
    taskController.updateTaskStatus,
));

router.post('/:id/assets', roleMiddleware(ROLE.COMPANY), taskAssetLimiter, upload.single('file'), createHandler(
    (req) => ({
        userId: req.user.userId,
        taskId: req.params.id,
        file: req.file,
    }),
    taskController.addAsset,
));

// Owner or the assigned student, the service decides which
router.get('/:id/assets', createHandler(
    (req) => ({
        userId: req.user.userId,
        role: req.user.role,
        taskId: req.params.id,
    }),
    taskController.getAssets,
));

router.delete('/:id/assets/:assetId', roleMiddleware(ROLE.COMPANY), createHandler(
    (req) => ({
        userId: req.user.userId,
        taskId: req.params.id,
        assetId: req.params.assetId,
    }),
    taskController.deleteAsset,
));

router.post('/:id/proposals', roleMiddleware(ROLE.STUDENT), requireVerified, createHandler(
    (req) => {
        const body = req.body || {};
        return {
            taskId: req.params.id,
            userId: req.user.userId,
            approach: body.approach,
            est_hrs: body.est_hrs,
            questions: body.questions,
        };
    },
    proposalController.sendProposal,
));

router.get('/:id/proposals', roleMiddleware(ROLE.COMPANY), createHandler(
    (req) => ({
        userId: req.user.userId,
        taskId: req.params.id,
    }),
    proposalController.taskProposals,
));

module.exports = router;
