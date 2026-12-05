const studentService = require('../services/studentService');
const proposalService = require('../services/proposalService');

module.exports = {
    userProfile: async (input) => {
        return await studentService.studentProfile(input.userId);
    },
    updateProfile: async (input) => {
        return await studentService.updateProfile(input.userId, input.bio, input.githubUrl, input.skills);
    },
    updatePassword: async (input) => {
        return await studentService.updatePassword(input.userId, input.currentPassword, input.newPassword);
    },
    getUniveristyMatches: async (input) => {
        return await studentService.getUniveristyMatches(input.uni);
    },
    studentVerification: async (input) => {
        return await studentService.studentVerification(input.userId, input.university, input.gradYear, input.uniEmail, input.bio );
    },
    validateVerificationCode: async (input) => {
        return await studentService.validateVerifCode(input.userId, input.code);
    },
    resendVerification: async (input) => {
        return await studentService.resendVerification(input.userId);
    },
    myProposals: async (input) => {
        return await proposalService.myProposals(input.userId);
    },
    myAssignments: async (input) => {
        return await studentService.studentAssignments(input.userId);
    },
    publicProfile: async (input) => {
        return await studentService.publicProfile(input.studentId);
    },
    reviewedTasks: async (input) => {
        return await studentService.acceptedTasks(input.userId);
    },
}
