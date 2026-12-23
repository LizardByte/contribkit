import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { describe, expect, it } from '@jest/globals'

// Run the TypeScript modules with the same loader as the development CLI.
// A separate process lets each case intercept fetch before ofetch is imported.
function runScenario(scenario) {
  execFileSync(process.execPath, [
    '--import', 'tsx',
    resolve('tests/fixtures/async-work.mjs'),
    scenario,
  ], { encoding: 'utf8', timeout: 10000 })
}

describe('asynchronous work', () => {
  it.each([
    {
      name: 'counts merged PRs beyond 1,000 and groups distinct repositories by owner',
      scenario: 'github',
    },
    {
      name: 'rejects incomplete GitHub results on API errors or stalled pagination',
      scenario: 'github-failure',
    },
    {
      name: 'handles an empty merged PR history and stops at the final page',
      scenario: 'github-empty',
    },
    {
      name: 'overlaps GitLab lookups with a cap, preserving contributor order and partial results',
      scenario: 'gitlab',
    },
    {
      name: 'renders circle badges in packed order with unchanged SVG output',
      scenario: 'circles',
    },
    {
      name: 'propagates circle image processing failures',
      scenario: 'circles-failure',
    },
  ])('$name', ({ scenario }) => {
    expect(() => runScenario(scenario)).not.toThrow()
  })
})
