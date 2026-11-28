/** GitHub transport, Issue/Project readers, and Project membership and field writes. */

import process from 'node:process'

import config from './config.json' with { type: 'json' }

const API_VERSION = '2026-03-10'
const OWNER_TYPES = new Set(['user', 'organization'])

function token() {
  const value = process.env.GH_TOKEN || process.env.GITHUB_TOKEN
  if (!value) throw new Error('GH_TOKEN 或 GITHUB_TOKEN 未设置')
  return value
}

function projectToken() {
  const value = process.env.PROJECT_TOKEN
  if (value) return value
  if (process.env.GITHUB_ACTIONS === 'true' || (!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN)) {
    throw new Error(
      'PROJECT_TOKEN 未设置：GITHUB_TOKEN 无法读取用户级 Projects v2。请在仓库 secrets 中配置 DSH_PROJECT_TOKEN（仅需 project 权限），见 .github/issue-management/README.md。',
    )
  }
  return token()
}

/**
 * Report whether Project tracking is enabled by config.json.
 * @returns {boolean} False only when config.projectsEnabled is explicitly false.
 */
export function projectTrackingEnabled() {
  return config.projectsEnabled !== false
}

/**
 * Return the configured Project owner kind after validating it.
 * @returns {'user'|'organization'} GraphQL owner root field.
 */
export function projectOwnerKind() {
  if (!OWNER_TYPES.has(config.ownerType)) {
    throw new Error(
      `config.ownerType 必须为 "user" 或 "organization"，当前为 ${JSON.stringify(config.ownerType)}；个人账号请使用 "user"。`,
    )
  }
  return config.ownerType
}

/**
 * Name the configured Project in diagnostics.
 * @returns {string} Owner kind, Project number and title, and owner login.
 */
export function projectTarget() {
  const kind = projectOwnerKind() === 'user' ? '用户级' : '组织级'
  return `${kind} Project #${config.projectNumber} "${config.projectTitle}"（${config.owner}）`
}

function assertProjectTrackingEnabled() {
  if (!projectTrackingEnabled()) {
    throw new Error(
      'Project 跟踪已禁用（config.json 的 projectsEnabled=false）。配置 Project 字段与 PROJECT_TOKEN 后将其改为 true；运行 node .github/issue-management/policy.mjs doctor 查看缺失项。',
    )
  }
}

function assertProject(project) {
  if (!project) {
    throw new Error(
      `找不到${projectTarget()}。请检查 config.json 的 owner、ownerType、projectNumber 与 projectTitle，并确认 PROJECT_TOKEN 可读取该 Project（用户级 Project 需要 project 权限）。`,
    )
  }
  if (project.title !== config.projectTitle) {
    throw new Error(
      `Project 标题不匹配：config.projectTitle 期望 "${config.projectTitle}"，GitHub 返回 "${project.title}"（${projectTarget()}）。`,
    )
  }
}

/**
 * Validate the Project fields the policy and lifecycle read or write.
 * @param {object} project ProjectV2 node with its first 50 fields.
 * @param {{includeStartDate?: boolean}} options Validate the Start Date field when true.
 * @returns {{statusField: object, priorityField: object, startDateField: object|null}} Validated fields.
 */
export function validateProject(project, { includeStartDate = false } = {}) {
  const errors = []
  const nodes = project.fields.nodes
  const statusField = nodes.find((field) => field?.name === 'Status')
  if (!statusField) {
    errors.push('Project 缺少 Status 字段；请在 Project 设置中添加名为 "Status" 的 Single select 字段。')
  } else {
    const statusOptions = statusField.options?.map((option) => option.name) ?? []
    const missingStatuses = config.statuses.filter((status) => !statusOptions.includes(status))
    if (missingStatuses.length > 0) {
      errors.push(
        `Project Status 缺少选项 ${missingStatuses.join(', ')}；现有选项：${statusOptions.join(', ') || '（无）'}。请在 Project 设置中补齐，或更新 config.statuses。`,
      )
    }
  }
  const priorityField = nodes.find((field) => field?.name === config.priorityField)
  if (!priorityField) {
    errors.push(
      `Project 缺少 ${config.priorityField} 字段；请在 Project 设置中添加 Single select 字段 "${config.priorityField}"，或更新 config.priorityField。`,
    )
  } else if (priorityField.dataType !== 'SINGLE_SELECT') {
    errors.push(`Project ${config.priorityField} 字段必须为 Single Select。`)
  } else if (priorityField.isIssueField) {
    errors.push(`Project ${config.priorityField} 字段必须为 Project custom field。`)
  }
  const startDateField = includeStartDate
    ? nodes.find((field) => field?.name === config.startDateField)
    : null
  if (includeStartDate && !startDateField) {
    errors.push(
      `Project 缺少 ${config.startDateField} 字段；请在 Project 设置中添加 Date 字段 "${config.startDateField}"，或更新 config.startDateField。`,
    )
  } else if (startDateField && startDateField.dataType !== 'DATE') {
    errors.push(`Project ${config.startDateField} 字段必须为 Date。`)
  } else if (startDateField?.isIssueField) {
    errors.push(`Project ${config.startDateField} 字段必须为 Project Date 字段。`)
  }
  if (errors.length > 0) {
    throw new Error(`${projectTarget()} 配置不完整：\n${errors.map((error) => `- ${error}`).join('\n')}`)
  }
  return { statusField, priorityField, startDateField }
}

/**
 * Send one GitHub REST request; HTTP failures retain the method, path, status, and body.
 * @param {string} path API path including any query string.
 * @param {object} options Fetch options; allow404 returns null for a 404.
 * @returns {Promise<object|null>} Decoded JSON, or null for an allowed 404 or a 204.
 */
export async function api(path, options = {}) {
  const { allow404 = false, ...requestOptions } = options
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': API_VERSION,
    'User-Agent': 'dsh-issue-policy',
    ...requestOptions.headers,
  }
  headers.Authorization ??= `Bearer ${token()}`
  const response = await fetch(`${process.env.GITHUB_API_URL ?? 'https://api.github.com'}${path}`, {
    ...requestOptions,
    headers,
  })
  if (allow404 && response.status === 404) return null
  if (!response.ok) {
    const body = await response.text()
    throw new Error(`${requestOptions.method ?? 'GET'} ${path}: ${response.status} ${body}`)
  }
  if (response.status === 204) return null
  return response.json()
}

/**
 * Send one Project-authenticated GraphQL request; reject joined GraphQL error messages.
 * @param {string} query GraphQL document.
 * @param {object} variables GraphQL variables.
 * @returns {Promise<object>} GraphQL data.
 */
export async function graphql(query, variables) {
  const result = await api('/graphql', {
    method: 'POST',
    body: JSON.stringify({ query, variables }),
    headers: {
      Authorization: `Bearer ${projectToken()}`,
      'Content-Type': 'application/json',
    },
  })
  if (result.errors?.length) throw new Error(result.errors.map((error) => error.message).join('; '))
  return result.data
}

const PROJECT_FIELDS = `fields(first: 50) {
  nodes {
    ... on ProjectV2Field {
      id
      name
      dataType
      isIssueField
    }
    ... on ProjectV2SingleSelectField {
      id
      name
      dataType
      isIssueField
      options { id name }
    }
  }
}`

/**
 * Read and validate the configured Project without reading an Issue.
 * @returns {Promise<object>} Project and the fields policy and lifecycle require.
 */
export async function readProject() {
  assertProjectTrackingEnabled()
  const ownerKind = projectOwnerKind()
  const data = await graphql(
    `query($owner: String!, $project: Int!) {
      ${ownerKind}(login: $owner) {
        projectV2(number: $project) {
          id
          title
          ${PROJECT_FIELDS}
        }
      }
    }`,
    { owner: config.owner, project: config.projectNumber },
  )
  const project = data[ownerKind]?.projectV2
  assertProject(project)
  return { project, ...validateProject(project, { includeStartDate: true }) }
}

/**
 * Read one Issue together with its Project planning values.
 * @param {number} number Same-repository Issue number.
 * @param {string|null|undefined} status Optional known Project status.
 * @returns {Promise<object|null>} Issue snapshot, or null when the number identifies a pull request.
 */
export async function issueSnapshot(number, status = undefined) {
  const issue = await api(`/repos/${config.owner}/${config.repository}/issues/${number}`)
  if (issue.pull_request) return null
  const context = await projectContext(number)
  return {
    number,
    nodeId: issue.node_id,
    labels: issue.labels.map((label) => label.name),
    type: issue.type?.name ?? null,
    priority: context.item?.priorityValue?.name ?? null,
    status: status === undefined ? (context.item?.fieldValueByName?.name ?? null) : status,
    state: issue.state,
    stateReason: issue.state_reason ?? null,
  }
}

/**
 * Read and validate the configured Project fields and one Issue’s membership.
 * @param {number} number Same-repository Issue number.
 * @param {boolean} includeStatusActor Include the latest matching status-event actor.
 * @param {boolean} includeStartDate Include and validate the Project Start Date field.
 * @returns {Promise<object>} Project, Issue, fields, optional item, and status actor; never writes.
 */
export async function projectContext(number, includeStatusActor = false, includeStartDate = false) {
  assertProjectTrackingEnabled()
  const ownerKind = projectOwnerKind()
  const data = await graphql(
    `query(
      $owner: String!
      $repository: String!
      $number: Int!
      $project: Int!
      $includeStatusActor: Boolean!
      $includeStartDate: Boolean!
      $priorityField: String!
      $startDateField: String!
    ) {
      ${ownerKind}(login: $owner) {
        projectV2(number: $project) {
          id
          title
          ${PROJECT_FIELDS}
        }
      }
      repository(owner: $owner, name: $repository) {
        issue(number: $number) {
          id
          timelineItems(last: 100, itemTypes: [PROJECT_V2_ITEM_STATUS_CHANGED_EVENT])
            @include(if: $includeStatusActor) {
            nodes {
              ... on ProjectV2ItemStatusChangedEvent {
                actor { login }
                project { id }
                status
              }
            }
          }
          projectItems(first: 20, includeArchived: true) {
            nodes {
              id
              project { id }
              fieldValueByName(name: "Status") {
                ... on ProjectV2ItemFieldSingleSelectValue { name optionId }
              }
              priorityValue: fieldValueByName(name: $priorityField) {
                ... on ProjectV2ItemFieldSingleSelectValue { name optionId }
              }
              startDateValue: fieldValueByName(name: $startDateField)
                @include(if: $includeStartDate) {
                ... on ProjectV2ItemFieldDateValue { date }
              }
            }
          }
        }
      }
    }`,
    {
      owner: config.owner,
      repository: config.repository,
      number,
      project: config.projectNumber,
      includeStatusActor,
      includeStartDate,
      priorityField: config.priorityField,
      startDateField: config.startDateField,
    },
  )
  const project = data[ownerKind]?.projectV2
  const issue = data.repository?.issue
  assertProject(project)
  const fields = validateProject(project, { includeStartDate })
  if (!issue) throw new Error(`#${number} 不存在`)
  const item = issue.projectItems.nodes.find((candidate) => candidate.project.id === project.id)
  const latestStatusEvent = issue.timelineItems?.nodes
    ?.filter((event) => event?.project?.id === project.id)
    .at(-1)
  const statusActor =
    latestStatusEvent && latestStatusEvent.status === item?.fieldValueByName?.name
      ? (latestStatusEvent.actor?.login ?? null)
      : null
  return { project, issue, ...fields, item, statusActor }
}

/**
 * Read Project membership and add the Issue when absent.
 * @param {number} number Same-repository Issue number.
 * @param {boolean} includeStartDate Include and validate the Project Start Date field.
 * @returns {Promise<object>} Project context with an existing or newly added item.
 */
export async function ensureProjectItem(number, includeStartDate = false) {
  const context = await projectContext(number, false, includeStartDate)
  if (context.item) return context
  const data = await graphql(
    `mutation($projectId: ID!, $contentId: ID!) {
      addProjectV2ItemById(input: {projectId: $projectId, contentId: $contentId}) {
        item { id }
      }
    }`,
    { projectId: context.project.id, contentId: context.issue.id },
  )
  return {
    ...context,
    item: {
      id: data.addProjectV2ItemById.item.id,
      fieldValueByName: null,
      priorityValue: null,
      startDateValue: null,
    },
  }
}

/**
 * Initialize one Issue's Project Start Date when it is empty.
 * @param {number} number Same-repository Issue number.
 * @param {string} date Date in YYYY-MM-DD form.
 * @returns {Promise<void>} Resolves after the conditional Project update.
 */
export async function initializeIssueStartDate(number, date) {
  const context = await ensureProjectItem(number, true)
  if (context.item.startDateValue?.date) return
  await graphql(
    `mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $date: Date!) {
      updateProjectV2ItemFieldValue(input: {
        projectId: $projectId,
        itemId: $itemId,
        fieldId: $fieldId,
        value: {date: $date}
      }) { projectV2Item { id } }
    }`,
    {
      projectId: context.project.id,
      itemId: context.item.id,
      fieldId: context.startDateField.id,
      date,
    },
  )
}

/**
 * Write the named Status option unless the supplied item already has it.
 * @param {object} context Project context with an item and Status options.
 * @param {string} status Configured Status option name.
 * @returns {Promise<void>} Resolves after the optional update; rejects an unknown option.
 */
export async function updateStatus(context, status) {
  const option = context.statusField.options.find((candidate) => candidate.name === status)
  if (!option) throw new Error(`Status 不存在：${status}`)
  if (context.item.fieldValueByName?.name === status) return
  await graphql(
    `mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) {
      updateProjectV2ItemFieldValue(input: {
        projectId: $projectId,
        itemId: $itemId,
        fieldId: $fieldId,
        value: {singleSelectOptionId: $optionId}
      }) { projectV2Item { id } }
    }`,
    {
      projectId: context.project.id,
      itemId: context.item.id,
      fieldId: context.statusField.id,
      optionId: option.id,
    },
  )
}

/**
 * Ensure Project membership before updating an Issue’s Status.
 * @param {number} number Same-repository Issue number.
 * @param {string} status Configured Status option name.
 * @returns {Promise<void>} Resolves after membership and Status updates.
 */
export async function setStatus(number, status) {
  await updateStatus(await ensureProjectItem(number), status)
}
