const { Proposal, sequelize, User, Student, Task, Company, TaskAsset, Submission, Assignment } = require('../models');
const { Op } = require('sequelize');
const { ConflictError, BadRequestError, NotFoundError, ForbiddenError } = require('../utils/httpExceptions');
const { parseTaskId } = require('../utils/taskUtils');
const { validateRequiredText, validateOptionalText } = require('../utils/profileUtils');
const { queueNdaEmail } = require('../queues/ndaQueue');
const { PROPOSAL_STATUS } = require('../constants/proposalConstants');
const path = require('path');
const { TASK_UPLOAD_DIR, TASK_STATUS } = require('../constants/taskConstants');

// Student must have an accepted proposal on this task and have signed the NDA
async function assertNdaAccess(userId, taskId, include) {
    const student = await Student.findOne({ where: { user_id: userId }, attributes: ['id'] });
    if (!student) {
        throw new NotFoundError('Student profile not found');
    }

    const proposal = await Proposal.findOne({
        where: { task_id: taskId, student_id: student.id, status: PROPOSAL_STATUS.ACCEPTED },
        attributes: ['id', 'status', 'nda_signed', 'proposed_hours'],
        include,
    });

    if (!proposal) {
        throw new NotFoundError('No accepted proposal found for this task');
    }
    if (!proposal.nda_signed) {
        throw new ForbiddenError('Sign the NDA to view this task');
    }
    return proposal;
}

const MAX_APPROACH_LENGTH = 6000;
const MAX_QUESTIONS_LENGTH = 2000;
const MIN_PROPOSED_HOURS = 1;
const MAX_PROPOSED_HOURS = 500;

// JSON sends a number, a form sends a string of digits
function checkProposedHours(value) {
    const text = typeof value === 'number' ? String(value) : value;
    if (typeof text !== 'string' || !/^\d+$/.test(text)) {
        throw new BadRequestError('Estimated hours must be a whole number');
    }
    const hours = Number(text);
    if (hours < MIN_PROPOSED_HOURS || hours > MAX_PROPOSED_HOURS) {
        throw new BadRequestError(`Estimated hours must be between ${MIN_PROPOSED_HOURS} and ${MAX_PROPOSED_HOURS}`);
    }
    return hours;
}

async function studentIdOf(userId) {
    const student = await Student.findOne({ where: { user_id: userId }, attributes: ['id'] });
    if (!student) {
        throw new NotFoundError('Student profile not found');
    }
    return student.id;
}

async function companyIdOf(userId) {
    const company = await Company.findOne({ where: { user_id: userId }, attributes: ['id'] });
    if (!company) {
        throw new NotFoundError('Company profile not found');
    }
    return company.id;
}

module.exports = {
    assertNdaAccess,
    sendProposal: async (userId, rawTaskId, approach, est_hrs, questions) => {
        // body may send the id as a number or a string
        const taskId = parseTaskId(String(rawTaskId));
        const cleanApproach = validateRequiredText(approach, 'Approach', MAX_APPROACH_LENGTH);
        const hours = checkProposedHours(est_hrs);
        const cleanQuestions = validateOptionalText(questions ?? null, 'Questions', MAX_QUESTIONS_LENGTH);

        const studentId = await studentIdOf(userId);

        const task = await Task.findByPk(taskId, { attributes: ['id', 'status'] });
        if (!task) {
            throw new NotFoundError('Task not found');
        }
        if (task.status !== TASK_STATUS.OPEN) {
            throw new ConflictError('Task is not open for proposals');
        }

        const alreadySent = await Proposal.findOne({
           where: { task_id: taskId, student_id: studentId }
        });

        if (alreadySent) {
           throw new ConflictError('Proposal already sent for this task');
        }

        try {
            const proposal = await Proposal.create({
                task_id: taskId,
                student_id: studentId,
                approach: cleanApproach,
                proposed_hours: hours,
                status: PROPOSAL_STATUS.PENDING,
                questions: cleanQuestions,
            });
            return { statusCode: 201, data: proposal };
        } catch (err) {
            // Two requests at once both passed the check above, the unique (task, student) constraint stops the second
            if (err.name === 'SequelizeUniqueConstraintError') {
                throw new ConflictError('Proposal already sent for this task');
            }
            throw err;
        }
    },
    myProposals: async (userId) => {
        const studentId = await studentIdOf(userId);

        const proposals = await Proposal.findAll({
           where: { student_id: studentId },
           attributes: ['id', 'status', 'proposed_hours', 'created_at', 'nda_signed'],
           include: [{
               model: Task,
               attributes: ['id', 'title', 'task_type', 'difficulty', 'deadline'],
               include: { model: Company, attributes: ['name'] },
           }, { model: Submission, attributes: ['id', 'submitted_at', 'zip_status']}],
           order: [['created_at', 'DESC']],
       });

       return { data: proposals };
    },
    // Company's side of proposals. Send all awaiting proposals when company checks their Assignment tab
    companyTaskProposals: async (taskId) => {
        const proposals = await Proposal.findAll({
            where: { task_id: taskId },
            include: {
                model: Student,
                attributes: ['id'],
                include: {
                    model: User,
                    attributes: ['first_name', 'last_name', 'email'],
                },
            }
        })
        
        console.log(proposals);

        return { data: proposals };
    },
    /**
     * @param {*} userId - obtain f,l name and studentId, and whatever else using userId
     * @param {*} taskId - to know for which task we are updating nda_signed
     */
    signSnda: async (userId, taskId, firstName, lastName) => {
        if (typeof firstName !== 'string' || !firstName.trim() ||
           typeof lastName !== 'string' || !lastName.trim()) {
           throw new BadRequestError('Invalid name or name not provided');
        }

        const user = await User.findByPk(userId, { include: { model: Student, attributes: ['id'] } });
        if (!user || !user.Student) {
            throw new NotFoundError('Student profile not found');
        }
        const studentId = user.Student.id;
        const f = user.first_name.trim().toLowerCase();
        const l = user.last_name.trim().toLowerCase();

        if (f !== firstName.trim().toLowerCase() || l !== lastName.trim().toLowerCase()) {
            throw new BadRequestError("Full name doesn't match what's on the record");
        }

        const [affectedCount] = await Proposal.update(
            { nda_signed: true },
            { where: { task_id: taskId, student_id: studentId, status: PROPOSAL_STATUS.ACCEPTED } }
        );
        
        if (affectedCount === 0) {
            throw new NotFoundError('No accepted proposal found for this task');
        }

        return { data: { success: true, message: 'nda succesfully signed' }};
    },
    // Task details for the student's work page, only after their proposal is accepted and NDA signed
    assignedTaskDetails: async (userId, rawTaskId) => {
        const taskId = parseTaskId(rawTaskId);

        const proposal = await assertNdaAccess(userId, taskId, {
            model: Task,
            attributes: ['id', 'title', 'description', 'difficulty', 'estimated_hours', 'deadline', 'task_type', 'status'],
            include: [
                { model: Company, attributes: ['name', 'website'] },
                { model: TaskAsset, attributes: ['original_filename', 'file_type', 'uploaded_at'] },
            ],
        });

        return { data: { task: proposal.Task, proposal: { id: proposal.id, status: proposal.status, proposed_hours: proposal.proposed_hours } } };
    },
    // Path on disk to the task zip, the route streams it with res.download
    taskZipPath: async (userId, rawTaskId) => {
        const taskId = parseTaskId(rawTaskId);
        await assertNdaAccess(userId, taskId);

        const asset = await TaskAsset.findOne({ where: { task_id: taskId } });
        if (!asset) throw new NotFoundError('No file for this task');

        return {
            filePath: path.join(TASK_UPLOAD_DIR, asset.stored_filename),
            downloadName: asset.original_filename,
        };
    },

    displayStudentWork: async (userId) => {
        const user = await Student.findOne({ where: { user_id: userId }, attributes: ['id'] });
        if (!user) {
            throw new BadRequestError('no student found for given id');
        }

        const proposals = await Proposal.findAll({
           where: { student_id: user.id, status: PROPOSAL_STATUS.ACCEPTED, nda_signed: true },
           attributes: ['id', 'status', 'proposed_hours', 'created_at', 'nda_signed'],
           include: [
               {
                   model: Task,
                   attributes: ['id', 'title', 'task_type', 'difficulty', 'deadline'],
                   include: { model: Company, attributes: ['name'] },
               },
               { model: Submission, attributes: ['id', 'submitted_at', 'zip_status'] },
           ],
           order: [['created_at', 'DESC'], [Submission, 'submitted_at', 'DESC']],
       });

        return { data: proposals };
    },

    // The owner's view of who applied. Withdrawn proposals are not applicants any more.
    taskProposals: async (userId, rawTaskId) => {
        const taskId = parseTaskId(rawTaskId);
        const companyId = await companyIdOf(userId);

        const task = await Task.findByPk(taskId, { attributes: ['id', 'company_id'] });
        if (!task) {
            throw new NotFoundError('Task not found');
        }
        if (task.company_id !== companyId) {
            throw new ForbiddenError('You do not have access to this task');
        }

        const proposals = await Proposal.findAll({
            where: { task_id: taskId, status: { [Op.ne]: PROPOSAL_STATUS.WITHDRAWN } },
            attributes: ['id', 'status', 'approach', 'proposed_hours', 'questions', 'nda_signed', 'created_at'],
            include: {
                model: Student,
                attributes: ['id', 'university', 'graduation_year', 'github_url', 'skills', 'verification_status'],
                include: { model: User, attributes: ['first_name', 'last_name'] },
            },
            order: [['created_at', 'DESC'], ['id', 'DESC']],
        });

        return { data: proposals };
    },

    // Student edits (approach, est_hrs, questions) or withdraws (status: 'withdrawn') while it is still pending
    updateProposal: async (userId, rawProposalId, { status, approach, est_hrs, questions }) => {
        const proposalId = parseTaskId(rawProposalId, 'proposal');

        const isEdit = approach !== undefined || est_hrs !== undefined || questions !== undefined;
        const changes = {};
        if (status !== undefined) {
            if (status !== PROPOSAL_STATUS.WITHDRAWN) {
                throw new BadRequestError('Status can only be set to withdrawn');
            }
            if (isEdit) {
                throw new BadRequestError('Withdraw a proposal without editing it');
            }
            changes.status = PROPOSAL_STATUS.WITHDRAWN;
        } else if (!isEdit) {
            throw new BadRequestError('No changes provided');
        }
        if (approach !== undefined) changes.approach = validateRequiredText(approach, 'Approach', MAX_APPROACH_LENGTH);
        if (est_hrs !== undefined) changes.proposed_hours = checkProposedHours(est_hrs);
        if (questions !== undefined) changes.questions = validateOptionalText(questions, 'Questions', MAX_QUESTIONS_LENGTH);

        const studentId = await studentIdOf(userId);

        const proposal = await sequelize.transaction(async (t) => {
            // Locked and checked again, so an accept can't slip in between the check and the update
            const current = await Proposal.findByPk(proposalId, { transaction: t, lock: t.LOCK.UPDATE });
            if (!current) {
                throw new NotFoundError('Proposal not found');
            }
            if (current.student_id !== studentId) {
                throw new ForbiddenError('You do not have access to this proposal');
            }
            if (current.status !== PROPOSAL_STATUS.PENDING) {
                throw new ConflictError('Only pending proposals can be changed');
            }
            return await current.update(changes, { transaction: t });
        });

        return { data: proposal };
    },

    // Owner picks one proposal. In a single transaction: the assignment is created, the task becomes assigned,
    // the proposal is accepted (NDA still to sign) and every other pending proposal on the task is rejected.
    acceptProposal: async (userId, rawProposalId) => {
        const proposalId = parseTaskId(rawProposalId, 'proposal');
        const companyId = await companyIdOf(userId);

        const found = await Proposal.findByPk(proposalId, {
            attributes: ['id', 'task_id'],
            include: { model: Student, attributes: ['id'], include: { model: User, attributes: ['email'] } },
        });
        if (!found) {
            throw new NotFoundError('Proposal not found');
        }

        let assignment;
        try {
            assignment = await sequelize.transaction(async (t) => {
                // The task row is locked first, so two accepts on the same task run one after the other
                const task = await Task.findByPk(found.task_id, { transaction: t, lock: t.LOCK.UPDATE });
                if (!task) {
                    throw new NotFoundError('Task not found');
                }
                if (task.company_id !== companyId) {
                    throw new ForbiddenError('You do not have access to this task');
                }
                if (task.status !== TASK_STATUS.OPEN) {
                    throw new ConflictError('Task is not open to assign a student');
                }

                const proposal = await Proposal.findByPk(proposalId, { transaction: t, lock: t.LOCK.UPDATE });
                if (proposal.status !== PROPOSAL_STATUS.PENDING) {
                    throw new ConflictError('Only pending proposals can be accepted');
                }

                const created = await Assignment.create({
                    task_id: task.id,
                    student_id: proposal.student_id,
                    deadline: task.deadline,
                }, { transaction: t });

                await task.update({ status: TASK_STATUS.ASSIGNED }, { transaction: t });
                await proposal.update({ status: PROPOSAL_STATUS.ACCEPTED, nda_signed: false }, { transaction: t });
                await Proposal.update(
                    { status: PROPOSAL_STATUS.REJECTED },
                    {
                        where: { task_id: task.id, id: { [Op.ne]: proposal.id }, status: PROPOSAL_STATUS.PENDING },
                        transaction: t,
                    },
                );

                return created;
            });
        } catch (err) {
            // task_id is unique on assignments, a task can't be assigned twice
            if (err.name === 'SequelizeUniqueConstraintError') {
                throw new ConflictError('Task is already assigned');
            }
            throw err;
        }

        // The accepted student can't see the task until the NDA is signed, so the email goes out right away.
        // The assignment is already saved, so a queue problem is reported instead of failing the request.
        let ndaEmailQueued = true;
        try {
            await queueNdaEmail({
                id: assignment.task_id,
                email: found.Student.User.email,
                link: `${process.env.STUDENT_NDA_SIGN_PAGE}${assignment.task_id}`,
            });
        } catch (err) {
            console.error(err);
            ndaEmailQueued = false;
        }

        return {
            statusCode: 201,
            data: { ...assignment.toJSON(), proposal_id: proposalId, nda_email_queued: ndaEmailQueued },
        };
    },
}
