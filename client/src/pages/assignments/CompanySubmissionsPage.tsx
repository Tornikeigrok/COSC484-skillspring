import { Link } from 'react-router-dom';
import { Badge, DateLabel, EmptyState, ErrorMessage, Loading } from '../../components/ui';
import { useFetchAllTasks } from '../business-tasks/hooks';
import { manageTaskUrl } from '../business-tasks/constants/manage-task';
import { initials } from '../../utils/task-display';
import { useTaskSubmissions } from './hooks';
import type { TaskSubmission } from './hooks';
import { cx } from '../../utils/cx';
import styles from './AssignmentsPage.module.css';

// Only tasks a student is working on (or finished) can have submissions.
// Rejecting work closes the task, so closed tasks can have submissions too.
const WITH_WORK = ['in_progress', 'submitted', 'completed', 'closed'];

type Tone = 'success' | 'warning' | 'error';

// Where a task stands, from the review of its latest submission.
// The task's own status can't tell: after "changes requested" it goes back to in_progress.
function reviewState(latest: TaskSubmission): { label: string; tone: Tone; waiting: boolean } {
  switch (latest.Review?.status) {
    case 'accept':
      return { label: 'Approved', tone: 'success', waiting: false };
    case 'reject':
      return { label: 'Rejected', tone: 'error', waiting: false };
    case 'request_changes':
      return { label: 'Changes requested', tone: 'warning', waiting: false };
    default:
      return { label: 'Awaiting review', tone: 'warning', waiting: true };
  }
}

export default function CompanySubmissionsPage() {
  const tasks = useFetchAllTasks();
  const working = (tasks.data ?? []).filter((t) => WITH_WORK.includes(t.status));
  const results = useTaskSubmissions(working.map((t) => t.id));

  const failed = tasks.error ?? results.find((r) => r.error)?.error;

  // One row per task: a resubmission after changes requested is a new version, not a new row
  const groups = working
    .map((task, i) => {
      const subs = [...(results[i]?.data ?? [])].sort((a, b) =>
        b.submitted_at.localeCompare(a.submitted_at),
      );
      return subs.length ? { task, latest: subs[0], versions: subs.length, state: reviewState(subs[0]) } : null;
    })
    .filter((group) => group !== null)
    // work waiting on the company first, then newest
    .sort(
      (a, b) =>
        Number(b.state.waiting) - Number(a.state.waiting) ||
        b.latest.submitted_at.localeCompare(a.latest.submitted_at),
    );

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <h1 className={styles.title}>Submissions</h1>
        <p className={styles.subtitle}>Work students have submitted for your tasks.</p>
      </header>

      {tasks.isPending || results.some((r) => r.isPending) ? (
        <Loading />
      ) : failed ? (
        <ErrorMessage
          error={failed}
          retry={() => {
            tasks.refetch();
            results.forEach((r) => r.refetch());
          }}
        />
      ) : groups.length ? (
        <div className={styles.table}>
          <div className={cx(styles.row, styles.submissionRow, styles.head)} aria-hidden="true">
            <span>Task</span>
            <span className={styles.hideSm}>Student</span>
            <span>Status</span>
            <span className={styles.hideSm}>Latest</span>
          </div>

          {groups.map(({ task, latest, versions, state }) => {
            const user = latest.Student?.User;
            const name = user ? `${user.first_name} ${user.last_name}` : 'Student';
            return (
              <Link
                key={task.id}
                className={cx(styles.row, styles.submissionRow)}
                to={manageTaskUrl(task.id, 'submission')}
              >
                <span className={styles.task}>
                  <span className={styles.logo} aria-hidden="true">
                    {initials(name)}
                  </span>
                  <span className={styles.taskText}>
                    <span className={styles.taskTitle}>{task.title}</span>
                    <span className={styles.company}>
                      {versions > 1 ? `${versions} submissions` : latest.notes || 'No notes'}
                    </span>
                  </span>
                </span>
                <span className={cx(styles.taskText, styles.hideSm)}>
                  <span className={styles.taskTitle}>{name}</span>
                  <span className={styles.company}>{user?.email}</span>
                </span>
                <span>
                  <Badge tone={state.tone}>{state.label}</Badge>
                </span>
                <span className={cx(styles.dueDate, styles.hideSm)}>
                  <DateLabel value={latest.submitted_at} />
                </span>
              </Link>
            );
          })}
        </div>
      ) : (
        <EmptyState title="No submissions yet">
          Submissions appear here once a selected student uploads their work.
        </EmptyState>
      )}
    </div>
  );
}
