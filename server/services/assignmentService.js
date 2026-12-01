const { Assignment, Task, Company, Student, Proposal, Submission, Review, Rating } = require('../models');
const { NotFoundError, BadRequestError, ForbiddenError, ConflictError } = require('../utils/httpExceptions');
const { ROLE } = require('../constants/authConstants');
const { TASK_STATUS } = require('../constants/taskConstants');
const { SUBMISSION_ZIP_STATUS } = require('../constants/submissionConstants');
const { REVIEW_CRITERIA } = require('../constants/reviewConstants');
const { RATING_MIN, RATING_MAX, MAX_RATING_COMMENT_LENGTH } = require('../constants/ratingConstants');
const { parseTaskId } = require('../utils/taskUtils');
const { validateOptionalText } = require('../utils/profileUtils');
const { submitWork } = require('./taskService');

async function loadAssignment(rawAssignmentId) {
    const assignmentId = parseTaskId(rawAssignmentId, 'assignment');
    const assignment = await Assignment.findByPk(assignmentId, {
        attributes: ['id', 'task_id', 'student_id'],
        include: { model: Task, attributes: ['id', 'company_id', 'status'] },
    });
    if (!assignment) {
        throw new NotFoundError('Assignment not found');
    }
    return assignment;
}

async function assertAssignedStudent(userId, assignment) {
    const student = await Student.findOne({ where: { user_id: userId }, attributes: ['id'] });
    if (!student) {
        throw new NotFoundError('Student profile not found');
    }
    if (assignment.student_id !== student.id) {
        throw new ForbiddenError('You do not have access to this assignment');
    }
}

async function assertTaskOwner(userId, assignment) {
    const company = await Company.findOne({ where: { user_id: userId }, attributes: ['id'] });
    if (!company) {
        throw new NotFoundError('Company profile not found');
    }
    if (assignment.Task.company_id !== company.id) {
        throw new ForbiddenError('You do not have access to this assignment');
    }
}

module.exports = {
    // The assigned student hands in a zip and/or a GitHub URL. Same scan and review as the legacy submit route.
    submitWork: async (userId, rawAssignmentId, file, notes, githubUrl) => {
        const assignment = await loadAssignment(rawAssignmentId);
        await assertAssignedStudent(userId, assignment);

        const result = await submitWork(userId, assignment.task_id, { file, notes, githubUrl });
        return { statusCode: 201, ...result };
    },

    // Owner and assigned student. The company only gets submissions that passed the zip checks,
    // the student sees all of their own (zip_status says why one did not go through).
    getSubmissions: async (userId, role, rawAssignmentId) => {
        const assignment = await loadAssignment(rawAssignmentId);

        const where = { student_id: assignment.student_id };
        if (role === ROLE.COMPANY) {
            await assertTaskOwner(userId, assignment);
            where.zip_status = SUBMISSION_ZIP_STATUS.ACCEPTED;
        } else if (role === ROLE.STUDENT) {
            await assertAssignedStudent(userId, assignment);
        } else {
            throw new ForbiddenError('Forbidden');
        }

        const submissions = await Submission.findAll({
            where,
            attributes: ['id', 'github_url', 'notes', 'zip_status', 'submitted_at'],
            include: [
                { model: Proposal, attributes: [], where: { task_id: assignment.task_id }, required: true },
                // null until the company reviews it
                { model: Review, attributes: ['id', 'status', 'feedback', ...REVIEW_CRITERIA, 'reviewed_at'] },
            ],
            order: [['submitted_at', 'DESC'], ['id', 'DESC']],
        });

        return { data: submissions };
    },

    // Owner rates the student once the task is completed. One rating per assignment.
    rateStudent: async (userId, rawAssignmentId, rating, comment) => {
        if (!Number.isInteger(rating) || rating < RATING_MIN || rating > RATING_MAX) {
            throw new BadRequestError(`Rating must be a whole number from ${RATING_MIN} to ${RATING_MAX}`);
        }
        const cleanComment = comment === undefined
            ? null
            : validateOptionalText(comment, 'Comment', MAX_RATING_COMMENT_LENGTH);

        const assignment = await loadAssignment(rawAssignmentId);
        await assertTaskOwner(userId, assignment);

        if (assignment.Task.status !== TASK_STATUS.COMPLETED) {
            throw new ConflictError('Only a completed task can be rated');
        }

        const alreadyRated = await Rating.findOne({ where: { assignment_id: assignment.id }, attributes: ['id'] });
        if (alreadyRated) {
            throw new ConflictError('This assignment has already been rated');
        }

        try {
            const created = await Rating.create({
                assignment_id: assignment.id,
                student_id: assignment.student_id,
                company_id: assignment.Task.company_id,
                rating,
                comment: cleanComment,
            });
            return { statusCode: 201, data: created };
        } catch (err) {
            // Two requests at once both passed the check above, assignment_id is unique
            if (err.name === 'SequelizeUniqueConstraintError') {
                throw new ConflictError('This assignment has already been rated');
            }
            throw err;
        }
    },
};
