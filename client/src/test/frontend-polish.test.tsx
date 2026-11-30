import { expect, test } from 'vitest';
import { filterTasks } from '../pages/discover/utils/filter-tasks';
import type { AvailableTask } from '../pages/discover/hooks';
import { proposalDecisionSummary } from '../pages/profile/ProposalHistory';
import type { MyProposal } from '../pages/proposal/hooks';

const task = (id: number, title: string, description: string): AvailableTask => ({
  id, title, description, Company: { name: 'Example' }, created_at: '2026-11-30',
} as AvailableTask);
const tasks = [task(1, 'JavaScript dashboard', 'React frontend'), task(2, 'Java backend', 'Node.js migration'), task(3, 'Data task', 'Python')];
const filters = { q: '', types: [], difficulties: [], sort: 'recent' as const };

test('technology keywords match task text, not substrings of other languages', () => {
  expect(filterTasks(tasks, { ...filters, technologies: ['Java'] }).map((t) => t.id)).toEqual([2]);
  expect(filterTasks(tasks, { ...filters, technologies: ['React', 'Python'] }).map((t) => t.id)).toEqual([1, 3]);
  expect(filterTasks(tasks, { ...filters, technologies: ['Node.js'] }).map((t) => t.id)).toEqual([2]);
  expect(filterTasks(tasks, { ...filters, technologies: ['React'], q: 'backend' })).toEqual([]);
  expect(filterTasks(tasks, filters)).toHaveLength(3);
});

test('proposal acceptance excludes pending decisions and handles no decisions', () => {
  const proposals = ['accepted', 'rejected', 'pending', 'pending'].map((status) => ({ status }) as MyProposal);
  expect(proposalDecisionSummary(proposals)).toEqual({ accepted: 1, rejected: 1, rate: 50 });
  expect(proposalDecisionSummary([proposals[2]])).toEqual({ accepted: 0, rejected: 0, rate: null });
});
