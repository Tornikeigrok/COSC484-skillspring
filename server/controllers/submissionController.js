const companyService = require('../services/companyService');
const { REVIEW_VERDICT_ALIASES } = require('../constants/reviewConstants');

module.exports = {
    // Same review as /api/company/submissions/:id/review, this route also takes approved / changes_requested / rejected
    reviewSubmission: async (input) => {
        const verdict = Object.hasOwn(REVIEW_VERDICT_ALIASES, input.verdict)
            ? REVIEW_VERDICT_ALIASES[input.verdict]
            : input.verdict;
        return await companyService.reviewSubmission(input.userId, input.submissionId, verdict, input.feedback, input);
    },
}
