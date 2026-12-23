import type { Provider, Sponsorship } from '../types.js'
import { $fetch } from 'ofetch'
import { getCredentials } from '../configs/credentials.js'

export const GitHubContributionsProvider: Provider = {
  name: 'githubContributions',
  fetchSponsors(config) {
    if (!config.githubContributions?.login)
      throw new Error('GitHub login is required for githubContributions provider')

    return fetchGitHubContributions(
      getCredentials(config).githubContributions?.token,
      config.githubContributions.login,
      config.githubContributions.maxContributions,
      config.githubContributions.logarithmicScaling,
    )
  },
}

interface RepositoryOwner {
  login: string
  url: string
  avatarUrl: string
  __typename: 'User' | 'Organization'
}

interface OwnerContributions {
  owner: RepositoryOwner
  totalPRs: number
  repoUrls: Set<string>
}

interface PullRequestPage {
  nodes: Array<{ repository: { url: string; owner: RepositoryOwner } }>
  pageInfo: { hasNextPage: boolean; endCursor: string | null }
}

interface PullRequestResponse {
  data?: { user: { pullRequests: PullRequestPage } | null }
  errors?: Array<{ message: string }>
}

// The user's pullRequests connection can be paged beyond GitHub Search's 1,000-result limit.
const mergedPRQuery = `
  query($login: String!, $after: String) {
    user(login: $login) {
      pullRequests(first: 100, after: $after, states: [MERGED], orderBy: { field: CREATED_AT, direction: ASC }) {
        pageInfo { hasNextPage endCursor }
        nodes {
          repository {
            url
            owner { login url avatarUrl __typename }
          }
        }
      }
    }
  }
`

async function fetchMergedPRPage(token: string, login: string, after: string | null): Promise<PullRequestPage> {
  const response = await $fetch<PullRequestResponse>('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `bearer ${token}` },
    body: { query: mergedPRQuery, variables: { login, after } },
  })

  if (response.errors?.length)
    throw new Error(`GitHub API error: ${response.errors.map(error => error.message).join(', ')}`)

  const page = response.data?.user?.pullRequests
  if (!page)
    throw new Error(`Missing GitHub pull requests for ${login}`)

  return page
}

async function fetchMergedPRsByOwner(token: string, login: string): Promise<OwnerContributions[]> {
  const owners = new Map<string, OwnerContributions>()
  let after: string | null = null

  do {
    const { nodes, pageInfo } = await fetchMergedPRPage(token, login, after) // NOSONAR(typescript:S9382): Each page requires the previous response's endCursor.
    for (const { repository } of nodes) {
      const { owner, url } = repository
      let contributions = owners.get(owner.login)
      if (!contributions) {
        contributions = { owner, totalPRs: 0, repoUrls: new Set() }
        owners.set(owner.login, contributions)
      }
      contributions.totalPRs++
      contributions.repoUrls.add(url)
    }

    const { hasNextPage, endCursor } = pageInfo
    if (hasNextPage && (!endCursor || endCursor === after))
      throw new Error(`Missing or repeated GitHub pull request cursor for ${login}`)
    after = hasNextPage ? endCursor : null
  } while (after)

  return Array.from(owners.values())
}

function applyContributionScaling(
  totalPRs: number,
  maxContributions?: number,
  logarithmicScaling?: boolean,
): number {
  let scaled = totalPRs

  // Apply logarithmic scaling if enabled
  if (logarithmicScaling && scaled > 0) {
    // Use log10(x + 1) to handle values smoothly
    // Multiply by 10 to keep numbers in a reasonable range
    scaled = Math.log10(scaled + 1) * 10
  }

  // Apply max cap if specified
  if (maxContributions !== undefined && scaled > maxContributions) {
    scaled = maxContributions
  }

  return scaled
}

function convertToSponsorships(
  aggregated: OwnerContributions[],
  maxContributions?: number,
  logarithmicScaling?: boolean,
): Sponsorship[] {
  return aggregated
    .toSorted((a, b) => b.totalPRs - a.totalPRs)
    .map(({ owner, totalPRs, repoUrls }) => {
      const scaledPRs = applyContributionScaling(totalPRs, maxContributions, logarithmicScaling)
      const linkUrl = repoUrls.size === 1 ? Array.from(repoUrls)[0] : owner.url
      return {
        sponsor: { type: owner.__typename, login: owner.login, name: owner.login, avatarUrl: owner.avatarUrl, linkUrl, socialLogins: { github: owner.login } },
        isOneTime: false,
        monthlyDollars: scaledPRs,
        privacyLevel: 'PUBLIC',
        tierName: 'Repository',
        createdAt: new Date().toISOString(),
        provider: 'githubContributions',
        raw: { owner, totalPRs, scaledPRs, repoCount: repoUrls.size },
      }
    })
}

export async function fetchGitHubContributions(
  token: string | undefined,
  login: string,
  maxContributions?: number,
  logarithmicScaling?: boolean,
): Promise<Sponsorship[]> {
  if (!token)
    throw new Error('GitHub token is required')

  if (!login)
    throw new Error('GitHub login is required')

  const aggregated = await fetchMergedPRsByOwner(token, login)
  console.log(`[contribkit][githubContributions] found merged PRs for ${aggregated.length} repository owners`)

  const scalingInfo = []
  if (maxContributions !== undefined)
    scalingInfo.push(`max cap: ${maxContributions}`)
  if (logarithmicScaling)
    scalingInfo.push('logarithmic scaling enabled')
  if (scalingInfo.length > 0)
    console.log(`[contribkit][githubContributions] applying contribution scaling: ${scalingInfo.join(', ')}`)

  return convertToSponsorships(aggregated, maxContributions, logarithmicScaling)
}
