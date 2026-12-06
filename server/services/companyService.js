const { sequelize, User, Company, Task, TaskAsset, Student, Proposal, Submission, Review, Assignment } = require('../models');
const { SUBMISSION_ZIP_STATUS } = require('../constants/submissionConstants');
const { REVIEW_VERDICT, REVIEW_SCORE_MIN, REVIEW_SCORE_MAX, REVIEW_CRITERIA, MAX_FEEDBACK_LENGTH } = require('../constants/reviewConstants');
const { NotFoundError, BadRequestError, ForbiddenError, ConflictError, UnauthorizedError } = require('../utils/httpExceptions');
const { validateName, validateEmail, validatePassword } = require('../utils/authUtils');
const bcrypt = require('bcrypt');
const { validateRequiredText, validateOptionalText, validateOptionalUrl } = require('../utils/profileUtils');
const { websiteDomain, isSameOrSubdomain, isFreeEmailDomain, sameWebsite } = require('../utils/domainUtils');
const redis = require('../utils/redisClient');
const crypto = require('crypto');
const { queueVerificationEmail } = require('../queues/emailQueue');
const { queueNdaEmail } = require('../queues/ndaQueue');
const { VERIFICATION_STATUS, verificationCodeFormat } = require('../constants/authConstants');
const { checkTitle, checkDesc, checkEstHrs, checkDeadline, checkTaskType, checkFileExists, checkZipContents, checkDifficulty, parseTaskId, saveZip } =require('../utils/taskUtils');
const { TASK_STATUS, ASSET_TYPE, TASK_UPLOAD_DIR, AUTOMATION_FAILED } = require('../constants/taskConstants');
const { PROPOSAL_STATUS } = require('../constants/proposalConstants');
const path = require('path');
const fs = require('fs/promises');
const { queueTaskCheck } = require('../queues/taskQueue');


async function fetchProfile(userId, options = {}) {
    const user = await User.findByPk(userId, {
        attributes: ['email', 'first_name', 'last_name', 'role', 'created_at'],
        include: {
            model: Company,
            attributes: ['name', 'website', 'description', 'verification_status'],
        },
        ...options,
    });

    if (!user || !user.Company) {
        throw new NotFoundError('Company profile not found');
    }
    return user;
}

/* Validate the code sent to the work email */
async function validateVerificationCode(userId, code) {
    if (typeof code !== 'string' || !verificationCodeFormat.test(code)) {
        throw new BadRequestError('Code must be 6 digits');
    }

    const key = `verify:${userId}`;
    const raw = await redis.get(key);

    if (!raw) {
        throw new BadRequestError('No active code, request a new one');
    }

    // sha256 is deterministic, same code hashed twice produces the exact same hash
    const pending = JSON.parse(raw);
    const providedCode = crypto.createHash('sha256').update(code).digest('hex');

    if (pending.hashedCode !== providedCode) {
        pending.attempts++;
        if (pending.attempts >= 3) {
            pending.hashedCode = null; // we gotta keep the data, only kill the code so that resend works
            await redis.set(key, JSON.stringify(pending), { KEEPTTL: true });
            throw new BadRequestError('Too many attempts, request a new code');
        }
        await redis.set(key, JSON.stringify(pending), { KEEPTTL: true });
        throw new BadRequestError(`Invalid code, ${3 - pending.attempts} attempt(s) left`);
    }

    const company = await Company.findOne({
        attributes: ['verification_status'],
        where: { user_id: userId },
    });
    if (!company) {
        throw new NotFoundError('Company profile not found');
    }
    if (company.verification_status === VERIFICATION_STATUS.VERIFIED) {
        await redis.del(key);
        throw new ConflictError('Company is already verified');
    }

    // The website is saved (and from now on locked) only once the email has been proven
    await Company.update(
        {
            website: pending.website,
            verification_status: VERIFICATION_STATUS.VERIFIED,
            description: sequelize.fn('COALESCE', pending.description, sequelize.col('description')),
        },
        { where: { user_id: userId } }
    );

    await redis.del(key);
    return { data: { verified: true } };
}

async function sendEmailVerif(userId, cleanEmail, website, description) {
    const code = crypto.randomInt(100000, 1000000).toString();
    const hashedCode = crypto.createHash('sha256').update(code).digest('hex');

    await redis.set(`verify:${userId}`, JSON.stringify({
        hashedCode,
        email: cleanEmail,
        website,
        description: description ?? null,
        attempts: 0,
    }), { EX: 900 });

    await queueVerificationEmail({ data: { email: 'tokoahari@gmail.com' }, code, type: 'company' });

    return { data: { verification_email_sent: true }};
}

// Only the owner can revise, and only a task that automated review rejected
function assertRevisable(task, companyId) {
    if (!task) {
        throw new NotFoundError('Task not found');
    }
    if (task.company_id !== companyId) {
        throw new ForbiddenError('You do not have access to this task');
    }
    if (task.status !== TASK_STATUS.REJECTED) {
        throw new BadRequestError('Only rejected tasks can be revised');
    }
}

module.exports = {
    companyProfile: async (userId) => {
        return { data: await fetchProfile(userId) };
    },

    // Partial update: only the fields that were sent are changed.
    // verification_status is deliberately NOT editable here (it must never come from the client).
    updatePassword: async (userId, currentPassword, newPassword) => {
        const cleanNewPassword = validatePassword(newPassword);

        const user = await User.findByPk(userId);
        const matches = user?.password_hash && typeof currentPassword === 'string'
            && await bcrypt.compare(currentPassword, user.password_hash);
        if (!matches) {
            throw new UnauthorizedError('Current password is incorrect');
        }

        if (await bcrypt.compare(cleanNewPassword, user.password_hash)) {
            throw new BadRequestError('New password must be different from your current password');
        }

        const hashNew = await bcrypt.hash(cleanNewPassword, 10);
        await user.update({ password_hash: hashNew, password_updated_at: new Date() });

        return { data: { password_updated: true } };
    },
    updateCompanyProfile: async (userId, input) => {
        const userChanges = {};
        const companyChanges = {};
        let lockedWebsiteResent = false;

        if (input.first_name !== undefined) userChanges.first_name = validateName(input.first_name, 'First name');
        if (input.last_name !== undefined) userChanges.last_name = validateName(input.last_name, 'Last name');
        if (input.name !== undefined) companyChanges.name = validateRequiredText(input.name, 'Company name', 160);
        if (input.description !== undefined) companyChanges.description = validateOptionalText(input.description, 'Description', 2000);

        if (input.website !== undefined) {
            const website = validateOptionalUrl(input.website, 'Website');
            const current = await Company.findOne({
                attributes: ['website', 'verification_status'],
                where: { user_id: userId },
            });
            if (!current) {
                throw new NotFoundError('Company profile not found');
            }

            if (current.verification_status !== VERIFICATION_STATUS.VERIFIED) {
                companyChanges.website = website;
            } else if (sameWebsite(website, current.website)) {
                // Locked once verified, but sending the same website back (e.g. the whole settings form) is fine.
                lockedWebsiteResent = true;
            } else {
                throw new ForbiddenError('Website cannot be changed after your company is verified');
            }
        }

        if (Object.keys(userChanges).length === 0 && Object.keys(companyChanges).length === 0) {
            if (lockedWebsiteResent) {
                // only the unchanged, locked website was sent: nothing to save
                return { data: await fetchProfile(userId) };
            }
            throw new BadRequestError('No changes provided');
        }

        await sequelize.transaction(async (t) => {
            if (Object.keys(userChanges).length > 0) {
                await User.update(userChanges, { where: { id: userId }, transaction: t });
            }
            if (Object.keys(companyChanges).length > 0) {
                const [rows] = await Company.update(companyChanges, { where: { user_id: userId }, transaction: t });
                if (rows === 0) throw new NotFoundError('Company profile not found');
            }
        });

        return { data: await fetchProfile(userId) };
    },

    // Tasks posted by this company, newest first.
    companyTasks: async (userId) => {
        const company = await Company.findOne({ where: { user_id: userId }, attributes: ['id'] });
        if (!company) {
            throw new NotFoundError('Company profile not found');
        }

        const tasks = await Task.findAll({
            where: { company_id: company.id },
            attributes: [
                'id', 'title', 'description', 'difficulty', 'estimated_hours', 'deadline',
                'status', 'task_type', 'created_at', 'rejected_reason',
                
                [sequelize.literal(`(SELECT COUNT(*)::int FROM proposals AS p WHERE p.task_id = "Task".id AND p.status = 'pending')`), 'proposal_count'],
            ],
            order: [['created_at', 'DESC'], ['id', 'DESC']],
        });

        return { data: tasks };
    },

    companyVerification: async (userId, website, workEmail, description) => {
        const company = await Company.findOne({
            attributes: ['website', 'verification_status'],
            where: { user_id: userId },
        });
        if (!company) {
            throw new NotFoundError('Company profile not found');
        }
        if (company.verification_status === VERIFICATION_STATUS.VERIFIED) {
            throw new ConflictError('Company is already verified');
        }

        if (typeof workEmail !== 'string') {
            throw new BadRequestError('Missing fields');
        }

        const cleanEmail = validateEmail(workEmail);

        // Website from the form, otherwise the one already saved on the profile
        const requestedWebsite = website === undefined ? null : validateOptionalUrl(website, 'Website');
        const cleanWebsite = requestedWebsite ?? company.website;
        if (!cleanWebsite) {
            throw new BadRequestError('Website is required');
        }

        const siteDomain = websiteDomain(cleanWebsite);
        if (!siteDomain) {
            throw new BadRequestError('Website must be a valid company domain');
        }

        const emailDomain = cleanEmail.split('@')[1];
        if (isFreeEmailDomain(emailDomain)) {
            throw new BadRequestError('Use your company work email, free email providers are not accepted');
        }
        if (!isSameOrSubdomain(emailDomain, siteDomain)) {
            throw new BadRequestError(`Work email must be on your company website's domain (${siteDomain})`);
        }

        const cleanDescription = description === undefined ? null : validateOptionalText(description, 'Description', 2000);

        await sendEmailVerif(userId, cleanEmail, cleanWebsite, cleanDescription);

        return { data: `verification code sent to the provided email` };
    },
    validateVerifCode: async (userId, code) => {
        return await validateVerificationCode(userId, code);
    },
    resendVerification: async (userId) => {
        const raw = await redis.get(`verify:${userId}`);
        if (!raw) {
            throw new BadRequestError('No pending verification, submit the form again');
        }

        // NX ensures we only create it once, if it already exists, don't
        // Returns null if they have re-send code less than 60 secs ago
        const cooldown = await redis.set(`resend-cooldown:${userId}`, '1', { NX: true, EX: 60 });

        if (!cooldown) {
            throw new BadRequestError('Please wait a minute before requesting a new code');
        }

        const pending = JSON.parse(raw);
        return await sendEmailVerif(userId, pending.email, pending.website, pending.description);
    },
    postTask: async (userId, taskTitle, taskDesc, taskType, difficulty, estimated_hours, deadline, file) => {
        checkFileExists(file);
        checkTaskType(taskType);
        checkDifficulty(difficulty);

        const title = checkTitle(taskTitle);
        const desc = checkDesc(taskDesc);
        const hrs = checkEstHrs(estimated_hours);
        const due = checkDeadline(deadline);

        const company = await Company.findOne({
            attributes: ['id'],
            where: { user_id: userId },
        });

        if (!company) {
           throw new NotFoundError('Company profile not found');
        }

        checkZipContents(file);

        const storedFilename = await saveZip(file);
        const fileForZip = path.join(TASK_UPLOAD_DIR, storedFilename);
        

        let taskCreated;
        try {
            taskCreated = await sequelize.transaction(async (t) => {
              const task = await Task.create(
                 {
                    company_id: company.id,
                    title,
                    description: desc,
                    difficulty,
                    estimated_hours: hrs,
                    deadline: due,
                    status: TASK_STATUS.IN_REVIEW,
                    task_type: taskType,
                 }, { transaction: t });
            
              await TaskAsset.create(
                {
                    task_id: task.id,
                    original_filename: file.originalname,
                    stored_filename: storedFilename,
                    file_type: ASSET_TYPE.ZIP,
                }, { transaction: t });

            return task;
        });
        } catch(err) {
            await fs.rm(fileForZip, { force: true });
            throw err;
        }

        try {
            await queueTaskCheck({ taskId: taskCreated.id, storedFilename });
        } catch (err) {
            console.error(err);
            await Task.update(
                { status: TASK_STATUS.ESCALATED, rejected_reason: AUTOMATION_FAILED },
                { where: { id: taskCreated.id } }
            );
        }

        return { data: { fileStored: true, id: taskCreated.id }};
    },

    // Replaces the zip (and details) of a rejected task and sends it back to automated review
    reviseTask: async (userId, rawTaskId, taskTitle, taskDesc, taskType, difficulty, estimated_hours, deadline, file) => {
        const taskId = parseTaskId(rawTaskId);
        checkFileExists(file);
        checkTaskType(taskType);
        checkDifficulty(difficulty);

        const title = checkTitle(taskTitle);
        const desc = checkDesc(taskDesc);
        const hrs = checkEstHrs(estimated_hours);
        const due = checkDeadline(deadline);

        const company = await Company.findOne({
            attributes: ['id'],
            where: { user_id: userId },
        });

        if (!company) {
           throw new NotFoundError('Company profile not found');
        }

        // Fail before the upload is written to disk
        assertRevisable(await Task.findByPk(taskId, { attributes: ['id', 'company_id', 'status'] }), company.id);

        checkZipContents(file);
        const storedFilename = await saveZip(file);

        let oldStoredFilename;
        try {
            await sequelize.transaction(async (t) => {
                // Locked and checked again, so two requests can't both revise the same task
                const task = await Task.findByPk(taskId, { transaction: t, lock: t.LOCK.UPDATE });
                assertRevisable(task, company.id);

                await task.update({
                    title,
                    description: desc,
                    difficulty,
                    estimated_hours: hrs,
                    deadline: due,
                    task_type: taskType,
                    status: TASK_STATUS.IN_REVIEW,
                    rejected_reason: null,
                }, { transaction: t });

                const newAsset = {
                    original_filename: file.originalname,
                    stored_filename: storedFilename,
                    file_type: ASSET_TYPE.ZIP,
                    uploaded_at: new Date(),
                };
                const asset = await TaskAsset.findOne({ where: { task_id: taskId }, transaction: t });
                if (asset) {
                    oldStoredFilename = asset.stored_filename;
                    await asset.update(newAsset, { transaction: t });
                } else {
                    await TaskAsset.create({ task_id: taskId, ...newAsset }, { transaction: t });
                }
            });
        } catch (err) {
            await fs.rm(path.join(TASK_UPLOAD_DIR, storedFilename), { force: true });
            throw err;
        }

        // The rejected zip is no longer referenced by anything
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

        return { data: { fileStored: true, id: taskId }};
    },
    /**
     * @param {*} id from tasks table, joined with task_assets 
     */
    taskDetails: async (id) => {
        const testAsstes = await Task.findOne({
            attributes: ['status'],
            include: {
                model: TaskAsset,
                attributes: ['original_filename', 'task_id', 'file_type', 'uploaded_at'],
            },
            where: { id },
        })
       
        return { data: { task_assets: testAsstes }};
    },
    displayMyTasks: async (userId) => {
        const company = await Company.findOne({
            attributes: ['id'],
            where: { user_id: userId },
        });

        const tasks = await Task.findAll({
            where: { company_id: company.id }
        });

        if (!tasks) {
            return { data: { tasks: 'No tasks' }}
        }

        return { data: { tasks }};
    },
    fetchProfileForView: async (studentId) => {
        const userInfo = await Student.findByPk(studentId, 
            { 
                attributes: ['user_id', 'github_url', 'university', 'graduation_year', 'verification_status', 'skills', 'bio'],
                include: [{
                    model: User,
                    attributes: ['first_name', 'last_name', 'role', 'email'],
                }, {
                    model: Submission,
                    attributes: ['id'],
                    include: {
                        model: Review,
                        attributes: ['status', 
                            'company_id', 
                            'functionality', 'quality', 
                            'documentation', 'communication', 'reviewed_at'],
                        include: {
                            model: Company,
                            attributes: ['name', 'website'],
                        },
                    },
                }],
            },
        );
        return { data: userInfo };
    },
    // Submissions for one of the company's tasks. Only clean zips, rejected and pending ones never reach the company
    taskSubmissions: async (userId, rawTaskId) => {
        const taskId = parseTaskId(rawTaskId);

        const company = await Company.findOne({ attributes: ['id'], where: { user_id: userId } });
        if (!company) {
            throw new NotFoundError('Company profile not found');
        }

        const task = await Task.findByPk(taskId, { attributes: ['company_id'] });
        if (!task) {
            throw new NotFoundError('Task not found');
        }
        if (task.company_id !== company.id) {
            throw new ForbiddenError('You do not have access to this task');
        }

        const submissions = await Submission.findAll({
            where: { zip_status: SUBMISSION_ZIP_STATUS.ACCEPTED },
            attributes: ['id', 'github_url', 'notes', 'submitted_at'],
            include: [
                { model: Proposal, attributes: [], where: { task_id: taskId }, required: true },
                {
                    model: Student,
                    attributes: ['id'],
                    include: { model: User, attributes: ['first_name', 'last_name', 'email'] },
                },
                // null until the company reviews it, then the client hides the review action
                {
                    model: Review,
                    attributes: ['id', 'status', 'feedback', ...REVIEW_CRITERIA, 'reviewed_at'],
                },
            ],
            order: [['submitted_at', 'DESC']],
        });

        return { data: submissions };
    },
    // Path on disk to a submission zip, the route streams it with res.download
    submissionZipPath: async (userId, rawSubmissionId) => {
        const submissionId = parseTaskId(rawSubmissionId, 'submission');

        const company = await Company.findOne({ attributes: ['id'], where: { user_id: userId } });
        if (!company) {
            throw new NotFoundError('Company profile not found');
        }

        // Only clean zips on this company's own tasks, same rule as taskSubmissions
        const submission = await Submission.findOne({
            where: { id: submissionId, zip_status: SUBMISSION_ZIP_STATUS.ACCEPTED },
            attributes: ['submission_zip_path'],
            include: {
                model: Proposal,
                attributes: ['id'],
                required: true,
                include: { model: Task, attributes: [], where: { company_id: company.id }, required: true },
            },
        });
        if (!submission) {
            throw new NotFoundError('Submission not found');
        }
        // A GitHub-URL-only submission has no zip to download
        if (!submission.submission_zip_path) {
            throw new NotFoundError('This submission has no zip file');
        }

        return {
            filePath: path.join(TASK_UPLOAD_DIR, submission.submission_zip_path),
            downloadName: `submission-${submissionId}.zip`,
        };
    },
    // Company's final review of a submission. The verdict decides where the task goes next.
    reviewSubmission: async (userId, rawSubmissionId, verdict, feedback, scores) => {
        const submissionId = parseTaskId(rawSubmissionId, 'submission');

        if (!Object.values(REVIEW_VERDICT).includes(verdict)) {
            throw new BadRequestError('Invalid verdict');
        }
        const cleanFeedback = validateRequiredText(feedback, 'Feedback', MAX_FEEDBACK_LENGTH);

        const cleanScores = {};
        for (const field of REVIEW_CRITERIA) {
            const score = scores[field];
            if (!Number.isInteger(score) || score < REVIEW_SCORE_MIN || score > REVIEW_SCORE_MAX) {
                throw new BadRequestError(`${field} must be a score from ${REVIEW_SCORE_MIN} to ${REVIEW_SCORE_MAX}`);
            }
            cleanScores[field] = String(score);
        }

        const company = await Company.findOne({ attributes: ['id'], where: { user_id: userId } });
        if (!company) {
            throw new NotFoundError('Company profile not found');
        }

        // Only clean zips on this company's own tasks, same rule as submissionZipPath
        const submission = await Submission.findOne({
            where: { id: submissionId, zip_status: SUBMISSION_ZIP_STATUS.ACCEPTED },
            attributes: ['id'],
            include: {
                model: Proposal,
                attributes: ['id', 'task_id'],
                required: true,
                include: { model: Task, attributes: [], where: { company_id: company.id }, required: true },
            },
        });
        if (!submission) {
            throw new NotFoundError('Submission not found');
        }

        const nextTaskStatus = {
            [REVIEW_VERDICT.ACCEPT]: TASK_STATUS.COMPLETED,
            [REVIEW_VERDICT.REQUEST_CHANGES]: TASK_STATUS.IN_PROGRESS, // student can submit again
            [REVIEW_VERDICT.REJECT]: TASK_STATUS.CLOSED,
        }[verdict];

        try {
            const review = await sequelize.transaction(async (t) => {
                // Conditional update so the task must still be waiting on a review, and two reviews can't both win
                const [moved] = await Task.update(
                    { status: nextTaskStatus },
                    { where: { id: submission.Proposal.task_id, status: TASK_STATUS.SUBMITTED }, transaction: t },
                );
                if (moved === 0) {
                    throw new BadRequestError('Submission is not awaiting review');
                }

                return await Review.create({
                    submission_id: submission.id,
                    company_id: company.id,
                    feedback: cleanFeedback,
                    status: verdict,
                    ...cleanScores,
                }, { transaction: t });
            });

            return { statusCode: 201, data: review };
        } catch (err) {
            // submission_id is unique, so an older submission can't be reviewed twice
            if (err.name === 'SequelizeUniqueConstraintError') {
                throw new ConflictError('This submission has already been reviewed');
            }
            throw err;
        }
    },
    // When company selects student, we send out an email.
    // Include taskId and student email so we send email to that address
    selectStudent: async (userId, email, rawTaskId) => {
        // body may send the id as a number or a string
        const taskId = parseTaskId(String(rawTaskId));
        if (typeof email !== 'string' || !email) {
            throw new BadRequestError('Student email is required');
        }

        const company = await Company.findOne({ attributes: ['id'], where: { user_id: userId } });
        if (!company) {
            throw new NotFoundError('Company profile not found');
        }

        await sequelize.transaction(async (t) => {
            // Locked so two requests can't select students for the same task at once
            const checkTask = await Task.findByPk(taskId, { transaction: t, lock: t.LOCK.UPDATE });
            if (!checkTask) {
                throw new NotFoundError('Task not found');
            }
            if (checkTask.company_id !== company.id) {
                throw new ForbiddenError('You do not have access to this task');
            }
            if (checkTask.status !== TASK_STATUS.OPEN) {
                throw new BadRequestError('Task not open to assign a student');
            }

            // Only the selected student's proposal on this task
            const proposal = await Proposal.findOne({
                where: { task_id: taskId, status: PROPOSAL_STATUS.PENDING },
                include: {
                    model: Student,
                    attributes: [],
                    required: true,
                    include: { model: User, attributes: [], where: { email }, required: true },
                },
                transaction: t,
            });
            if (!proposal) {
                throw new NotFoundError('No proposal from this student on this task');
            }

            await checkTask.update({ status: TASK_STATUS.IN_PROGRESS }, { transaction: t });

            // Students see it go to in-progress, initially nda is not signed
            await proposal.update({ status: PROPOSAL_STATUS.ACCEPTED, nda_signed: false }, { transaction: t });

            // Same record POST /api/proposals/:id/accept creates, so ratings work for either way of selecting
            await Assignment.create({
                task_id: taskId,
                student_id: proposal.student_id,
                deadline: checkTask.deadline,
            }, { transaction: t });
        });

        // this will send out the nda email
        await queueNdaEmail({ id: taskId, email, link: `${process.env.STUDENT_NDA_SIGN_PAGE}${taskId}` });

        return { data: { success: true, message: 'NDA email sent'} };
    },
};
