const { sequelize, Task, Company, Student, Submission, TaskAsset, Proposal } = require('../models');
const { Op } = require('sequelize');
const { ForbiddenError, NotFoundError, BadRequestError, ConflictError } = require('../utils/httpExceptions');
const { ROLE } = require('../constants/authConstants');
const { TASK_STATUS, TASK_UPLOAD_DIR, UNSCANNED_CODE, ASSET_TYPE, AUTOMATION_FAILED } = require('../constants/taskConstants');
const { PROPOSAL_STATUS } = require('../constants/proposalConstants');
const { SUBMISSION_ZIP_STATUS } = require('../constants/submissionConstants');
const { checkTitle, checkDesc, checkEstHrs, checkDeadline, checkTaskType, checkDifficulty, parseTaskId, checkFileExists, checkZipContents, checkNotes, saveZip } = require('../utils/taskUtils');
const { validateOptionalUrl } = require('../utils/profileUtils');
const { queueTaskCheck } = require('../queues/taskQueue');
const { checkFile } = require('../workers/taskWorker');
const { reviewTask } = require('./taskReviewService');
const { assertNdaAccess } = require('./proposalService');
const { UnrecoverableError } = require('bullmq');
const path = require('path');
const fs = require('fs/promises');

// A student can submit (or resubmit after changes were requested) while the task is in one of these
const SUBMITTABLE_FROM = [TASK_STATUS.ASSIGNED, TASK_STATUS.IN_PROGRESS];

const TASK_ATTRIBUTES = ['id', 'title', 'description', 'difficulty', 'estimated_hours', 'deadline', 'status', 'task_type', 'created_at'];

const COMPANY_INCLUDE = {
    model: Company,
    attributes: ['name', 'website', 'verification_status'],
};

function checkStatus(status) {
    if (!Object.values(TASK_STATUS).includes(status)) {
        throw new BadRequestError('Unknown task status');
    }
}

// A missing or empty filter means "no filter", anything else must be one valid value
function optionalFilter(value, field, check) {
    if (value === undefined || value === '') return undefined;
    if (typeof value !== 'string') {
        throw new BadRequestError(`${field} must be a single value`);
    }
    check(value);
    return value;
}

async function companyIdOf(userId) {
    const company = Number.isInteger(userId)
        ? await Company.findOne({ attributes: ['id'], where: { user_id: userId } })
        : null;
    if (!company) {
        throw new NotFoundError('Company profile not found');
    }
    return company.id;
}

// Owner only, and only while the task is still open
function assertOpenOwner(task, companyId) {
    if (!task) {
        throw new NotFoundError('Task not found');
    }
    if (task.company_id !== companyId) {
        throw new ForbiddenError('You do not have access to this task');
    }
    if (task.status !== TASK_STATUS.OPEN) {
        throw new ConflictError('Only open tasks can be changed');
    }
}

// JSON bodies send numbers, the shared validators expect the strings multipart forms send
const asText = (value) => (typeof value === 'number' ? String(value) : value);

// An owner can stop a task that nobody is working on. A task in_review is skipped because the worker
// would turn it back to open when its scan finishes, and assigned work needs a decision about the student first.
const OWNER_STATUSES = [TASK_STATUS.CLOSED, TASK_STATUS.CANCELLED];
const OWNER_STOPPABLE_FROM = [TASK_STATUS.OPEN, TASK_STATUS.REJECTED, TASK_STATUS.ESCALATED];

// Saves the student's work and decides the task's next status. Used by the legacy /api/tasks/:id/submit and
// by /api/assignments/:id/submissions. A GitHub URL alone is accepted, there is no zip to scan then.
async function submitWork(userId, taskId, { file, notes, githubUrl }) {
    const cleanNotes = checkNotes(notes);
    const cleanUrl = (githubUrl === undefined || githubUrl === null || githubUrl === '')
        ? null
        : validateOptionalUrl(githubUrl, 'GitHub URL');
    if (!file && !cleanUrl) {
        throw new BadRequestError('Submit a zip file or a GitHub URL');
    }
    if (file) checkFileExists(file);

    // Only the student with an accepted proposal and signed NDA can submit
    const proposal = await assertNdaAccess(userId, taskId, [
        { model: Student, attributes: ['id', 'github_url'] },
        { model: Task, attributes: ['id', 'status'] },
    ]);

    // Once a submission passes, the task waits on the company
    if (!SUBMITTABLE_FROM.includes(proposal.Task.status)) {
        throw new BadRequestError('Task is not accepting submissions');
    }

    let storedFilename = null;
    let zipStatus = SUBMISSION_ZIP_STATUS.ACCEPTED;
    let reasons = [];

    if (file) {
        storedFilename = await saveZip(file);

        let scan;
        try {
            scan = checkFile(storedFilename);
        } catch (err) {
            await fs.rm(path.join(TASK_UPLOAD_DIR, storedFilename), { force: true });
            // Size and count limits are the student's fault, anything else is ours
            if (err instanceof UnrecoverableError) throw new BadRequestError(err.message);
            throw err;
        }
        const { hardFlags, softFlags, textFiles, hasUnscanned } = scan;

        if (hardFlags.length > 0) {
            zipStatus = SUBMISSION_ZIP_STATUS.REJECTED;
            reasons = hardFlags;
        } else {
            const review = await reviewTask(softFlags, textFiles, ROLE.STUDENT)
                .catch(() => ({ verdict: 'escalate', reasons: ['Automated review could not complete'] }));

            switch (review.verdict) {
                case 'approve':
                    zipStatus = hasUnscanned ? SUBMISSION_ZIP_STATUS.PENDING : SUBMISSION_ZIP_STATUS.ACCEPTED;
                    reasons = hasUnscanned ? UNSCANNED_CODE : [];
                    break;
                case 'reject':
                    zipStatus = SUBMISSION_ZIP_STATUS.REJECTED;
                    reasons = review.reasons;
                    break;
                case 'escalate':
                    zipStatus = SUBMISSION_ZIP_STATUS.PENDING;
                    reasons = review.reasons;
                    break;
            }
        }
    }

    let submission;
    try {
        submission = await sequelize.transaction(async (t) => {
            // Only a clean zip moves the task forward, rejected or pending lets the student resubmit.
            // Conditional update so two concurrent accepted submissions can't both win.
            if (zipStatus === SUBMISSION_ZIP_STATUS.ACCEPTED) {
                const [moved] = await Task.update(
                    { status: TASK_STATUS.SUBMITTED },
                    { where: { id: proposal.Task.id, status: { [Op.in]: SUBMITTABLE_FROM } }, transaction: t },
                );
                if (moved === 0) {
                    throw new BadRequestError('Task is not accepting submissions');
                }
            }

            return await Submission.create({
                proposal_id: proposal.id,
                student_id: proposal.Student.id,
                submission_zip_path: storedFilename,
                github_url: cleanUrl ?? proposal.Student.github_url,
                notes: cleanNotes,
                zip_status: zipStatus,
            }, { transaction: t });
        });
    } catch (err) {
        if (storedFilename) {
            await fs.rm(path.join(TASK_UPLOAD_DIR, storedFilename), { force: true });
        }
        throw err;
    }

    return { data: { id: submission.id, zip_status: zipStatus, reasons } };
}

module.exports = {
    submitWork,

    // Students only see open tasks, companies only see their own tasks (any status)
    getTasks: async (userId, role, filters) => {
        const taskType = optionalFilter(filters.task_type, 'Task type', checkTaskType);
        const difficulty = optionalFilter(filters.difficulty, 'Difficulty', checkDifficulty);
        const status = optionalFilter(filters.status, 'Status', checkStatus);

        const where = {};
        if (taskType) where.task_type = taskType;
        if (difficulty) where.difficulty = difficulty;

        if (role === ROLE.STUDENT) {
            if (status && status !== TASK_STATUS.OPEN) {
                return { data: [] };
            }
            where.status = TASK_STATUS.OPEN;
        } else if (role === ROLE.COMPANY) {
            where.company_id = await companyIdOf(userId);
            if (status) where.status = status;
        } else {
            throw new ForbiddenError('Forbidden');
        }

        const tasks = await Task.findAll({
            where,
            attributes: TASK_ATTRIBUTES,
            include: COMPANY_INCLUDE,
            order: [['created_at', 'DESC'], ['id', 'DESC']],
        });

        return { data: tasks };
    },

    getTask: async (userId, role, rawTaskId) => {
        const taskId = parseTaskId(rawTaskId);

        const task = await Task.findByPk(taskId, {
            attributes: [...TASK_ATTRIBUTES, 'company_id'],
            include: COMPANY_INCLUDE,
        });
        if (!task) {
            throw new NotFoundError('Task not found');
        }

        // company_id is only needed for the ownership check, it is not sent to the client
        const { company_id, ...visibleTask } = task.toJSON();

        if (role === ROLE.STUDENT) {
            // Students can only see open tasks (assigned students will be allowed once assignments exist)
            if (task.status !== TASK_STATUS.OPEN) {
                throw new ForbiddenError('You do not have access to this task');
            }
        } else if (role === ROLE.COMPANY) {
            if (company_id !== await companyIdOf(userId)) {
                throw new ForbiddenError('You do not have access to this task');
            }
        } else {
            throw new ForbiddenError('Forbidden');
        }

        return { data: visibleTask };
    },

    // Same checks as a company upload, but run inline so the student gets the verdict right away
    submitTask: async (userId, rawTaskId, file, notes) => {
        const taskId = parseTaskId(rawTaskId);
        checkFileExists(file);
        return await submitWork(userId, taskId, { file, notes });
    },

    // Owner edits only the fields that were sent, and only while the task is open
    updateTask: async (userId, rawTaskId, fields) => {
        const taskId = parseTaskId(rawTaskId);

        const changes = {};
        if (fields.title !== undefined) changes.title = checkTitle(fields.title);
        if (fields.description !== undefined) changes.description = checkDesc(fields.description);
        if (fields.task_type !== undefined) {
            checkTaskType(fields.task_type);
            changes.task_type = fields.task_type;
        }
        if (fields.difficulty !== undefined) {
            checkDifficulty(fields.difficulty);
            changes.difficulty = fields.difficulty;
        }
        if (fields.estimated_hours !== undefined) changes.estimated_hours = checkEstHrs(asText(fields.estimated_hours));
        if (fields.deadline !== undefined) changes.deadline = checkDeadline(fields.deadline);

        if (Object.keys(changes).length === 0) {
            throw new BadRequestError('No changes provided');
        }

        const companyId = await companyIdOf(userId);

        await sequelize.transaction(async (t) => {
            // Locked and checked again, so an accept can't slip in between the check and the update
            const task = await Task.findByPk(taskId, { transaction: t, lock: t.LOCK.UPDATE });
            assertOpenOwner(task, companyId);
            await task.update(changes, { transaction: t });
        });

        return await module.exports.getTask(userId, ROLE.COMPANY, String(taskId));
    },

    // Owner closes or cancels a task nobody is working on. Proposals still waiting are rejected with it.
    updateTaskStatus: async (userId, rawTaskId, status) => {
        const taskId = parseTaskId(rawTaskId);
        if (!OWNER_STATUSES.includes(status)) {
            throw new BadRequestError('Status must be closed or cancelled');
        }

        const companyId = await companyIdOf(userId);

        await sequelize.transaction(async (t) => {
            const task = await Task.findByPk(taskId, { transaction: t, lock: t.LOCK.UPDATE });
            if (!task) {
                throw new NotFoundError('Task not found');
            }
            if (task.company_id !== companyId) {
                throw new ForbiddenError('You do not have access to this task');
            }
            if (!OWNER_STOPPABLE_FROM.includes(task.status)) {
                throw new ConflictError(`A ${task.status} task cannot be ${status}`);
            }

            await task.update({ status }, { transaction: t });
            await Proposal.update(
                { status: PROPOSAL_STATUS.REJECTED },
                { where: { task_id: taskId, status: PROPOSAL_STATUS.PENDING }, transaction: t },
            );
        });

        return { data: { id: taskId, status } };
    },

    // Replaces the task's zip. The new file is unvetted, so the task goes back through automated review
    // (same as revising a rejected task) and only reopens once the scan passes.
    addAsset: async (userId, rawTaskId, file) => {
        const taskId = parseTaskId(rawTaskId);
        checkFileExists(file);

        const companyId = await companyIdOf(userId);

        // Fail before the upload is written to disk
        assertOpenOwner(await Task.findByPk(taskId, { attributes: ['id', 'company_id', 'status'] }), companyId);

        checkZipContents(file);
        const storedFilename = await saveZip(file);

        let asset;
        let oldStoredFilename;
        try {
            asset = await sequelize.transaction(async (t) => {
                const task = await Task.findByPk(taskId, { transaction: t, lock: t.LOCK.UPDATE });
                assertOpenOwner(task, companyId);

                await task.update({ status: TASK_STATUS.IN_REVIEW, rejected_reason: null }, { transaction: t });

                const newAsset = {
                    original_filename: file.originalname,
                    stored_filename: storedFilename,
                    file_type: ASSET_TYPE.ZIP,
                    uploaded_at: new Date(),
                };
                const current = await TaskAsset.findOne({ where: { task_id: taskId }, transaction: t });
                if (current) {
                    oldStoredFilename = current.stored_filename;
                    return await current.update(newAsset, { transaction: t });
                }
                return await TaskAsset.create({ task_id: taskId, ...newAsset }, { transaction: t });
            });
        } catch (err) {
            await fs.rm(path.join(TASK_UPLOAD_DIR, storedFilename), { force: true });
            throw err;
        }

        if (oldStoredFilename) {
            await fs.rm(path.join(TASK_UPLOAD_DIR, oldStoredFilename), { force: true });
        }

        try {
            await queueTaskCheck({ taskId, storedFilename });
        } catch (err) {
            console.error(err);
            await Task.update(
                { status: TASK_STATUS.ESCALATED, rejected_reason: AUTOMATION_FAILED },
                { where: { id: taskId } }
            );
        }

        return {
            statusCode: 201,
            data: {
                id: asset.id,
                original_filename: asset.original_filename,
                file_type: asset.file_type,
                uploaded_at: asset.uploaded_at,
            },
        };
    },

    // Only the owner, or the student selected for the task (once they have signed the NDA)
    getAssets: async (userId, role, rawTaskId) => {
        const taskId = parseTaskId(rawTaskId);

        const task = await Task.findByPk(taskId, { attributes: ['id', 'company_id'] });
        if (!task) {
            throw new NotFoundError('Task not found');
        }

        if (role === ROLE.COMPANY) {
            if (task.company_id !== await companyIdOf(userId)) {
                throw new ForbiddenError('You do not have access to this task');
            }
        } else if (role === ROLE.STUDENT) {
            try {
                await assertNdaAccess(userId, taskId);
            } catch (err) {
                // No accepted proposal means this student isn't the assigned one
                if (err instanceof NotFoundError) {
                    throw new ForbiddenError('You do not have access to this task');
                }
                throw err;
            }
        } else {
            throw new ForbiddenError('Forbidden');
        }

        const assets = await TaskAsset.findAll({
            where: { task_id: taskId },
            attributes: ['id', 'original_filename', 'file_type', 'uploaded_at'],
            order: [['id', 'ASC']],
        });

        return { data: assets };
    },

    // Owner only, while the task is open. Returns nothing (204).
    deleteAsset: async (userId, rawTaskId, rawAssetId) => {
        const taskId = parseTaskId(rawTaskId);
        const assetId = parseTaskId(rawAssetId, 'asset');

        const companyId = await companyIdOf(userId);

        let storedFilename;
        await sequelize.transaction(async (t) => {
            const task = await Task.findByPk(taskId, { transaction: t, lock: t.LOCK.UPDATE });
            assertOpenOwner(task, companyId);

            const asset = await TaskAsset.findOne({ where: { id: assetId, task_id: taskId }, transaction: t });
            if (!asset) {
                throw new NotFoundError('Asset not found');
            }

            storedFilename = asset.stored_filename;
            await asset.destroy({ transaction: t });
        });

        await fs.rm(path.join(TASK_UPLOAD_DIR, storedFilename), { force: true });
    },
};
