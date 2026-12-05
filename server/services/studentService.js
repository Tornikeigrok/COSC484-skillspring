const { User, Student, Submission, Review, Proposal, Task, Company, Assignment, Rating, sequelize } = require('../models');
const { BadRequestError, ConflictError, UnauthorizedError, NotFoundError } = require('../utils/httpExceptions');
const { REVIEW_VERDICT, REVIEW_CRITERIA } = require('../constants/reviewConstants');
const { PROPOSAL_STATUS } = require('../constants/proposalConstants');
const { parseTaskId } = require('../utils/taskUtils');
const u = require('../us_universities.json');
const { validateEmail, validatePassword } = require('../utils/authUtils');
const bcrypt = require('bcrypt');
const { validateOptionalText, validateRequiredText, validateOptionalUrl } = require('../utils/profileUtils');
const redis = require('../utils/redisClient');
const crypto = require('crypto');
const { queueVerificationEmail } = require('../queues/emailQueue');
const { VERIFICATION_STATUS, verificationCodeFormat } = require('../constants/authConstants');

/* Validate the code sent to the email */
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

    await Student.update(
        {
            university: pending.university,
            graduation_year: pending.gradYear,
            verification_status: VERIFICATION_STATUS.VERIFIED,
            bio: sequelize.fn('COALESCE', pending.bio, sequelize.col('bio')),
        },
        { where: { user_id: userId }}
    );

    await redis.del(key);
    return { data: { verified: true } };
}

// Skills replace the whole list: send the full array each time, [] clears it
function validateSkills(skills) {
    if (!Array.isArray(skills) || skills.length > 30) {
        throw new BadRequestError('Skills must be a list of up to 30 items');
    }
    const clean = skills.map((s) => validateRequiredText(s, 'Skill', 50));
    return [...new Set(clean)];
}

async function sendEmailVerif(userId, cleanEmail, uniName, year, bio) {
    const code = crypto.randomInt(100000, 1000000).toString();
    const hashedCode = crypto.createHash('sha256').update(code).digest('hex');

    await redis.set(`verify:${userId}`, JSON.stringify({
        hashedCode,
        email: cleanEmail,
        university: uniName,
        gradYear: year,
        bio: bio ?? null,
        attempts: 0,
    }), { EX: 900 });

    await queueVerificationEmail({ data: { email: cleanEmail }, code });

    return { data: { verification_email_sent: true }};
}

module.exports = {
    studentProfile: async (userId) => {
        const user = await User.findByPk(userId, {
            attributes: ['email', 'first_name', 'last_name', 'role', 'created_at'],
            include: {
                model: Student,
                attributes: ['university', 'graduation_year', 'verification_status', 'bio', 'github_url', 'skills'],
            },
        });

        if (!user) {
            throw new BadRequestError(`Couldn't fetch your data.`);
        }

        return { data: user };
    },
    updateProfile: async (userId, bio, githubUrl, skills) => {
        const changes = {};
        if (bio !== undefined) changes.bio = validateOptionalText(bio, 'Bio', 2000);
        if (githubUrl !== undefined) changes.github_url = validateOptionalUrl(githubUrl, 'GitHub URL');
        if (skills !== undefined) changes.skills = validateSkills(skills);

        if (Object.keys(changes).length === 0) {
            throw new BadRequestError('No changes provided');
        }

        await Student.update(changes, { where: { user_id: userId }});

        return module.exports.studentProfile(userId);
    },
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
    getUniveristyMatches: async (uni) => {
        const q = (uni ?? '').trim().toLowerCase();
        if (q.length < 3) return { data: [] }
        return { data: u.filter((e) => e.name.toLowerCase().includes(q)).slice(0, 20) }
    },
    studentVerification: async (userId, university, gradYear, uniEmail, bio) => {
        const alreadyVerified = await Student.findOne({
            attributes: ['verification_status'],
            where: { user_id: userId }
        });
        if (alreadyVerified?.verification_status === VERIFICATION_STATUS.VERIFIED) {
            throw new ConflictError('User is already verified');
        }

        if (typeof university !== 'string' || typeof uniEmail !== 'string') {
            throw new BadRequestError('Missing fields');
        }
        
        const trimmedName = university.trim();
        const cleanEmail = validateEmail(uniEmail);
        const domainPart = cleanEmail.split('@')[1];
        const validUni = u.find((v) => v.name.toLowerCase() === trimmedName.toLowerCase());
        if (!validUni) {
            throw new BadRequestError('Invalid University');
        }
        
        if (!domainPart || !validUni.domains.some((v) => domainPart === v || domainPart.endsWith('.' + v))) {
            throw new BadRequestError('Invalid University email');
        }
        const currDate = new Date().getFullYear();
        const year = Number(gradYear);
        if (!Number.isInteger(year) || year < currDate || year > currDate + 4) {
            throw new BadRequestError('Invalid graduation year');
        }

        await sendEmailVerif(userId, cleanEmail, validUni.name, year, bio);

        return { data: `verification code sent to the provided email`}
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
        return await sendEmailVerif(userId, pending.email, pending.university, pending.gradYear, pending.bio);
    },
    // Reviewed work for the profile page, only final verdicts (accept/reject)
    acceptedTasks: async (userId) => {
        const student = await Student.findOne({ where: { user_id: userId }, attributes: ['id'] });
        if (!student) {
            throw new NotFoundError('Student profile not found');
        }

        const submissions = await Submission.findAll({
            where: { student_id: student.id },
            attributes: ['id', 'submitted_at'],
            include: [
                {
                    model: Review,
                    required: true,
                    where: { status: [REVIEW_VERDICT.ACCEPT, REVIEW_VERDICT.REJECT] },
                    attributes: ['status', 'feedback', ...REVIEW_CRITERIA, 'reviewed_at'],
                },
                {
                    model: Proposal,
                    attributes: ['id'],
                    include: {
                        model: Task,
                        attributes: ['id', 'title', 'task_type', 'difficulty'],
                        include: { model: Company, attributes: ['name'] },
                    },
                },
            ],
            order: [[Review, 'reviewed_at', 'DESC']],
        });

        return { data: submissions };
    },

    // Tasks this student was selected for, newest first. The task description is left out on purpose:
    // it stays behind the NDA, nda_signed tells the client whether the student can open the work yet.
    studentAssignments: async (userId) => {
        const student = await Student.findOne({ where: { user_id: userId }, attributes: ['id'] });
        if (!student) {
            throw new NotFoundError('Student profile not found');
        }

        const assignments = await Assignment.findAll({
            where: { student_id: student.id },
            attributes: ['id', 'task_id', 'assigned_at', 'deadline'],
            include: [
                {
                    model: Task,
                    attributes: ['id', 'title', 'task_type', 'difficulty', 'estimated_hours', 'status'],
                    include: { model: Company, attributes: ['name'] },
                },
                { model: Rating, attributes: ['rating', 'comment'] },
            ],
            order: [['assigned_at', 'DESC'], ['id', 'DESC']],
        });
        if (assignments.length === 0) {
            return { data: [] };
        }

        const proposals = await Proposal.findAll({
            where: {
                student_id: student.id,
                status: PROPOSAL_STATUS.ACCEPTED,
                task_id: assignments.map((a) => a.task_id),
            },
            attributes: ['task_id', 'nda_signed'],
        });
        const ndaByTask = new Map(proposals.map((p) => [p.task_id, p.nda_signed]));

        return {
            data: assignments.map((a) => ({ ...a.toJSON(), nda_signed: ndaByTask.get(a.task_id) ?? null })),
        };
    },

    // What a company sees about a student: no email. Completed tasks are the ones whose work was approved.
    publicProfile: async (rawStudentId) => {
        const studentId = parseTaskId(rawStudentId, 'student');

        const student = await Student.findByPk(studentId, {
            attributes: ['id', 'bio', 'github_url', 'university', 'graduation_year', 'verification_status', 'skills'],
            include: { model: User, attributes: ['first_name', 'last_name'] },
        });
        if (!student) {
            throw new NotFoundError('Student not found');
        }

        const completed = await Submission.findAll({
            where: { student_id: student.id },
            attributes: ['id'],
            include: [
                {
                    model: Review,
                    required: true,
                    where: { status: REVIEW_VERDICT.ACCEPT },
                    attributes: ['reviewed_at'],
                },
                {
                    model: Proposal,
                    required: true,
                    attributes: ['id'],
                    include: {
                        model: Task,
                        attributes: ['id', 'title', 'task_type', 'difficulty'],
                        include: { model: Company, attributes: ['name'] },
                    },
                },
            ],
            order: [[Review, 'reviewed_at', 'DESC']],
        });

        const ratings = await Rating.findAll({
            where: { student_id: student.id },
            attributes: ['id', 'rating', 'comment', 'created_at'],
            include: { model: Company, attributes: ['name'] },
            order: [['created_at', 'DESC'], ['id', 'DESC']],
        });
        const total = ratings.reduce((sum, r) => sum + r.rating, 0);

        const { User: user, ...profile } = student.toJSON();
        return {
            data: {
                ...profile,
                first_name: user.first_name,
                last_name: user.last_name,
                completed_tasks: completed.map((s) => ({
                    submission_id: s.id,
                    completed_at: s.Review.reviewed_at,
                    task: s.Proposal.Task,
                })),
                ratings,
                rating_count: ratings.length,
                average_rating: ratings.length ? Math.round((total / ratings.length) * 100) / 100 : null,
            },
        };
    },
}
