const REVIEW_VERDICT = {
    ACCEPT: 'accept',
    REJECT: 'reject',
    REQUEST_CHANGES: 'request_changes',
}

// The API also accepts the wording used in db_schema.sql, the stored value stays the one above
const REVIEW_VERDICT_ALIASES = {
    approved: REVIEW_VERDICT.ACCEPT,
    rejected: REVIEW_VERDICT.REJECT,
    changes_requested: REVIEW_VERDICT.REQUEST_CHANGES,
}

// Rubric scores, 1 = needs work ... 4 = exceptional
const REVIEW_SCORE_MIN = 1;
const REVIEW_SCORE_MAX = 4;
const REVIEW_CRITERIA = ['functionality', 'quality', 'documentation', 'communication'];
const MAX_FEEDBACK_LENGTH = 5000;

module.exports = {
    REVIEW_VERDICT,
    REVIEW_VERDICT_ALIASES,
    REVIEW_SCORE_MIN,
    REVIEW_SCORE_MAX,
    REVIEW_CRITERIA,
    MAX_FEEDBACK_LENGTH,
}
