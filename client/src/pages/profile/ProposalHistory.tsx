import { Link } from 'react-router-dom';
import { Badge, Card, DateLabel, EmptyState, ErrorMessage, Loading } from '../../components/ui';
import { useMyProposals, type MyProposal } from '../proposal/hooks';
import styles from './ProposalHistory.module.css';

export function proposalDecisionSummary(proposals: MyProposal[]) {
  const accepted = proposals.filter((p) => p.status === 'accepted').length;
  const rejected = proposals.filter((p) => p.status === 'rejected').length;
  const decided = accepted + rejected;
  return { accepted, rejected, rate: decided ? Math.round(accepted / decided * 100) : null };
}

export function ProposalHistory() {
  const { data: proposals = [], isPending, error, refetch } = useMyProposals();
  const { accepted, rejected, rate } = proposalDecisionSummary(proposals);
  const decisions = proposals.filter((p) => p.status === 'accepted' || p.status === 'rejected')
    .sort((a, b) => b.created_at.localeCompare(a.created_at));

  return (
    <Card>
      <section aria-labelledby="proposal-history-title">
        <div className={styles.header}>
          <h2 id="proposal-history-title">Proposal history</h2>
          <Link to="/student/proposals">All proposals →</Link>
        </div>
        {isPending ? <Loading /> : error ? <ErrorMessage error={error} retry={refetch} /> : (
          <>
            <dl className={styles.stats}>
              <div><dt>Accepted</dt><dd>{accepted}</dd></div>
              <div><dt>Declined</dt><dd>{rejected}</dd></div>
              <div><dt>Decision acceptance</dt><dd>{rate === null ? '—' : rate + '%'}</dd></div>
            </dl>
            <p className={styles.note}>Based on decided proposals only; pending proposals and submission reviews are separate.</p>
            {decisions.length ? (
              <ul className={styles.list}>
                {decisions.map((proposal) => (
                  <li key={proposal.id} className={styles.row}>
                    <div className={styles.details}>
                      <strong>{proposal.Task?.title ?? 'Task unavailable'}</strong>
                      <span>{proposal.Task?.Company?.name ?? 'Company unavailable'} · <DateLabel value={proposal.created_at} /></span>
                    </div>
                    <Badge tone={proposal.status === 'accepted' ? 'success' : 'error'}>
                      {proposal.status === 'accepted' ? 'Accepted' : 'Declined'}
                    </Badge>
                  </li>
                ))}
              </ul>
            ) : <EmptyState title="No proposal decisions yet.">Accepted and declined proposals will appear here.</EmptyState>}
          </>
        )}
      </section>
    </Card>
  );
}
