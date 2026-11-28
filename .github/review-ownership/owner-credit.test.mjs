import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { evaluateApproval, parseApprovalPolicy } from './check-approval.mjs'

const policySource = readFileSync(new URL('approval-policy.json', import.meta.url), 'utf8')
const HEAD_SHA = '1234567890abcdef1234567890abcdef12345678'
const pullRequestEvent = ({ author = '4478sc', repository = '4478sc/DSH_Linux' } = {}) => ({
  repository: { full_name: repository },
  pull_request: {
    number: 20,
    state: 'open',
    draft: false,
    user: { login: author, node_id: 'owner-id' },
    head: { sha: HEAD_SHA },
  },
})
const review = (login, state, submitted_at = '2026-09-14T00:00:00Z', id = 10) =>
  ({ user: { login }, state, submitted_at, id })
const noOwnership = async () => ({ totalLines: 0, reviewerLines: {} })

test('policy carries exactly one repository-scoped owner credit', () => {
  const policy = parseApprovalPolicy(policySource)
  assert.deepEqual(policy.authorOwnerCredit, {
    repository: '4478sc/dsh_linux',
    login: '4478sc',
    points: 2,
  })
  assert.equal(policy.requiredPoints, 2)
})

test('rejects malformed owner credit policy', () => {
  const base = { requiredPoints: 2, defaultPoints: 1, reviewerPoints: {} }
  for (const [credit, message] of [
    [{ repository: '4478sc', login: '4478sc', points: 2 }, /owner\/name/u],
    [{ repository: '4478sc/DSH_Linux', login: '4478sc', points: 0 }, /positive integer/u],
    [{ repository: '4478sc/DSH_Linux', login: '4478sc', points: 2, extra: true }, /contain only/u],
    [[], /must be an object/u],
  ]) {
    assert.throws(
      () => parseApprovalPolicy(JSON.stringify({ ...base, authorOwnerCredit: credit })),
      message,
    )
  }
})

test('owner credit satisfies the threshold for the configured owner on its own pull request', async () => {
  const result = await evaluateApproval({
    event: pullRequestEvent(),
    policySource,
    api: async (path) => {
      if (path.includes('/reviews?')) return []
    if (path.includes('/comments?')) return []
      if (path.includes('/comments?')) return []
      throw new Error(`unexpected API path ${path}`)
    },
    getMergedCount: async () => 0,
    getOwnership: noOwnership,
  })
  assert.equal(result.state, 'success')
  assert.equal(result.points, 2)
  assert.equal(result.approvals.length, 0)
})

test('owner credit never applies to a different repository or a different author', async () => {
  const api = async (path) => {
    if (path.includes('/reviews?')) return []
    if (path.includes('/comments?')) return []
    throw new Error(`unexpected API path ${path}`)
  }
  for (const event of [
    pullRequestEvent({ repository: 'someone/else' }),
    pullRequestEvent({ author: 'contributor' }),
  ]) {
    const result = await evaluateApproval({
      event, policySource, api, getMergedCount: async () => 0, getOwnership: noOwnership,
    })
    assert.equal(result.state, 'pending')
    assert.equal(result.points, 0)
  }
})

test('a blocking change request still wins over owner credit', async () => {
  const result = await evaluateApproval({
    event: pullRequestEvent(),
    policySource,
    api: async (path) => {
      if (path.includes('/reviews?')) return [review('07akioni', 'CHANGES_REQUESTED')]
      if (path.includes('/comments?')) return []
      if (path.includes('/collaborators/07akioni/permission')) return { permission: 'write' }
      throw new Error(`unexpected API path ${path}`)
    },
    getMergedCount: async () => 0,
    getOwnership: noOwnership,
  })
  assert.equal(result.state, 'pending')
  assert.deepEqual(result.blockers, ['07akioni'])
})
