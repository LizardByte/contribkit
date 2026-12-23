import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

function json(data) {
  return new Response(JSON.stringify(data), {
    headers: { 'Content-Type': 'application/json' },
  })
}

// Hold the first group of requests so concurrency and ordering checks do not
// depend on elapsed-time comparisons or external services.
function requestGate(size) {
  let active = 0
  let maximum = 0
  let started = 0
  let release
  let ready
  const pending = new Promise(resolve => release = resolve)
  const filled = new Promise(resolve => ready = resolve)

  return {
    async wait() {
      active++
      started++
      maximum = Math.max(maximum, active)
      if (started === size)
        ready()
      try {
        await pending
      }
      finally {
        active--
      }
    },
    async open() {
      let timer
      try {
        await Promise.race([
          filled,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Only ${started} requests started before the gate opened`)), 1000)
          }),
        ])
      }
      finally {
        clearTimeout(timer)
      }
      // Let queued microtasks run so an unbounded implementation exceeds size.
      await delay(0)
      assert.equal(started, size)
      release()
    },
    verify() {
      assert.equal(active, 0)
      assert.equal(maximum, size)
    },
  }
}

function pullRequest(login, repo) {
  const url = `https://github.com/${login}`
  return {
    repository: {
      url: `${url}/${repo}`,
      owner: { login, url, avatarUrl: `avatar-${login}`, __typename: 'Organization' },
    },
  }
}

function githubPage(nodes, hasNextPage, endCursor) {
  return json({ data: { user: { pullRequests: { nodes, pageInfo: { hasNextPage, endCursor } } } } })
}

async function github() {
  let page = 0
  globalThis.fetch = async (_url, options) => {
    const { query, variables } = JSON.parse(options.body)
    assert.match(query, /user\(login: \$login\)/)
    assert.match(query, /pullRequests\([^)]*states: \[MERGED\]/)
    assert.match(query, /after: \$after/)
    assert.equal(variables.login, 'contributor')
    assert.equal(variables.after, page ? `cursor-${page}` : null)
    page++
    if (page <= 10)
      return githubPage(Array.from({ length: 100 }, () => pullRequest('frequent', 'first')), true, `cursor-${page}`)

    assert.equal(page, 11)
    return githubPage([
      pullRequest('frequent', 'second'),
      pullRequest('older', 'only'),
      pullRequest('older', 'only'),
    ], false, 'last-cursor')
  }

  const { fetchGitHubContributions } = await import('../../src/providers/githubContributions.ts')
  const results = await fetchGitHubContributions('test-token', 'contributor', 100)
  assert.equal(page, 11)
  assert.deepEqual(results.map(({ sponsor, monthlyDollars, raw }) =>
    [sponsor.login, sponsor.linkUrl, monthlyDollars, raw.totalPRs, raw.repoCount]), [
    ['frequent', 'https://github.com/frequent', 100, 1001, 2],
    ['older', 'https://github.com/older/only', 2, 2, 1],
  ])
}

async function githubFailure() {
  let nextPage
  globalThis.fetch = async (_url, options) => {
    const { variables } = JSON.parse(options.body)
    if (variables.after === null)
      return githubPage([pullRequest('owner', 'repo')], true, 'next')
    return nextPage
  }

  const { fetchGitHubContributions } = await import('../../src/providers/githubContributions.ts')
  nextPage = json({ errors: [{ message: 'page unavailable' }], data: { user: null } })
  await assert.rejects(fetchGitHubContributions('test-token', 'contributor'), /page unavailable/)
  nextPage = githubPage([], true, 'next')
  await assert.rejects(fetchGitHubContributions('test-token', 'contributor'), /cursor/)
  nextPage = githubPage([], true, null)
  await assert.rejects(fetchGitHubContributions('test-token', 'contributor'), /cursor/)
}

async function githubEmpty() {
  globalThis.fetch = async () => githubPage([], false, null)
  const { fetchGitHubContributions } = await import('../../src/providers/githubContributions.ts')
  assert.deepEqual(await fetchGitHubContributions('test-token', 'contributor'), [])
}

async function gitlab() {
  const contributors = Array.from({ length: 101 }, (_, i) => ({
    name: `user${i}`, email: `${i}@example.test`, commits: i < 24 ? 2 : 0,
  }))
  const gate = requestGate(10)
  const pages = []
  const searched = []
  const warnings = []
  console.warn = (...args) => warnings.push(args.join(' '))

  globalThis.fetch = async (input) => {
    const url = new URL(input)
    if (url.pathname.endsWith('/contributors')) {
      const page = Number(url.searchParams.get('page'))
      pages.push(page)
      return json(contributors.slice((page - 1) * 100, page * 100))
    }
    const index = Number(url.searchParams.get('search').split('@')[0])
    searched.push(index)
    await gate.wait()
    if (index === 0)
      await delay(30)
    if (index === 3)
      return new Response('user unavailable', { status: 400 })
    return json(index === 4 ? [] : [{
      id: index, username: `user${index}`, name: `User ${index}`,
      avatar_url: `avatar${index}`, web_url: `https://gitlab.com/user${index}`,
    }])
  }

  const { fetchGitlabContributors } = await import('../../src/providers/gitlabContributors.ts')
  const result = fetchGitlabContributors('test-token', 123, 2)
  await gate.open()
  const sponsorships = await result
  gate.verify()
  assert.deepEqual(pages, [1, 2])
  assert.equal(searched.length, 24)
  assert.deepEqual(sponsorships.map(ship => ship.sponsor.login),
    Array.from({ length: 24 }, (_, i) => i).filter(i => i !== 3 && i !== 4).map(i => `user${i}`))
  assert.ok(sponsorships.every(ship => ship.monthlyDollars === 2))
  assert.equal(warnings.length, 1)
}

async function circles(failImage) {
  const { default: sharp } = await import('sharp')
  const { hierarchy, pack } = await import('d3-hierarchy')
  const { circlesRenderer } = await import('../../src/renders/circles.ts')
  const { generateBadge, SvgComposer } = await import('../../src/processing/svg.ts')
  const avatar = await sharp({ create: { width: 4, height: 4, channels: 4, background: 'red' } }).png().toBuffer()
  const sponsors = Array.from({ length: 20 }, (_, i) => ({
    sponsor: {
      type: 'User', login: `user${i}`, name: `User ${i}`, avatarUrl: 'avatar',
      avatarBuffer: failImage && i === 0 ? Buffer.from('invalid image') : avatar,
    },
    monthlyDollars: 20 - i,
  }))
  const config = {
    width: 200, imageFormat: 'png', svgInlineCSS: '', includePastSponsors: true,
    circles: { weightInterop: ship => ship.monthlyDollars },
  }
  if (failImage) {
    await assert.rejects(circlesRenderer.renderSVG(config, sponsors), /unsupported image format/i)
    return
  }

  const svg = await circlesRenderer.renderSVG(config, sponsors)
  const root = hierarchy({ ...sponsors[0], children: sponsors, id: 'root' })
    .sum(config.circles.weightInterop)
    .sort((a, b) => (b.value ?? 0) - (a.value ?? 0))
  const packed = pack().size([config.width, config.width]).padding(config.width / 400)(root).descendants().slice(1)
  const composer = new SvgComposer(config)
  // Reference the original badge coordinates and packed order.
  const badges = await Promise.all(packed.map(circle =>
    generateBadge(circle.x - circle.r, circle.y - circle.r, circle.data.sponsor, {
      name: false, boxHeight: circle.r * 2, boxWidth: circle.r * 2, avatar: { size: circle.r * 2 },
    }, 0.5, config.imageFormat, composer.getNextCropId())))
  badges.forEach(badge => composer.addRaw(badge))
  composer.height = config.width
  assert.equal(svg, composer.generateSvg())
  assert.equal(await circlesRenderer.renderSVG(config, []), new SvgComposer(config).addSpan(config.width).generateSvg())
}

const scenarios = {
  'github': github,
  'github-failure': githubFailure,
  'github-empty': githubEmpty,
  'gitlab': gitlab,
  'circles': () => circles(false),
  'circles-failure': () => circles(true),
}

assert.ok(Object.hasOwn(scenarios, process.argv[2]), 'Unknown test scenario')
await scenarios[process.argv[2]]()
