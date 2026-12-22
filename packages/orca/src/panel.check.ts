// `orca plugin check` renders the panel once per scenario, each with the worker on a fresh
// host. Seed agents so check shows populated slots. Run with
// MICRO_ORCA_NO_HARDWARE=1 so the worker does not open the real device.
import { defineCheck } from 'orca/testing'

export default defineCheck({
  fresh: {},
  agents: {
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'ws1',
            kind: 'worktree',
            name: 'demo',
            project: 'demo',
            projectId: 'proj1',
            path: '/tmp/demo',
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'agents.list': {
        agents: [
          {
            terminalId: 'term-1',
            title: 'Claude fix bug',
            agent: 'claude',
            state: 'blocked',
            stateStartedAt: 1000,
            sessionId: 'sess-1'
          },
          {
            terminalId: null,
            title: 'OpenCode chat',
            agent: 'opencode',
            state: 'working',
            stateStartedAt: 2000,
            sessionId: 'sess-2'
          }
        ]
      }
    }
  }
})
