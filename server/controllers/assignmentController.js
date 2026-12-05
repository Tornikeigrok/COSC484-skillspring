const assignmentService = require('../services/assignmentService');

module.exports = {
    submitWork: async (input) => {
        return await assignmentService.submitWork(input.userId, input.assignmentId, input.file, input.notes, input.githubUrl);
    },
    getSubmissions: async (input) => {
        return await assignmentService.getSubmissions(input.userId, input.role, input.assignmentId);
    },
    rateStudent: async (input) => {
        return await assignmentService.rateStudent(input.userId, input.assignmentId, input.rating, input.comment);
    },
}
