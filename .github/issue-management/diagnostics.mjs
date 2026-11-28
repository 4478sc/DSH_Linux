/** Human-readable Project configuration diagnostics for the doctor command and workflow steps. */

import process from 'node:process'

import config from './config.json' with { type: 'json' }
import { projectTrackingEnabled, readProject } from './github.mjs'

/**
 * Describe the configured Project target and whether tracking is enabled.
 * @returns {string} One diagnostic summary line.
 */
export function projectSummary() {
  const mode = projectTrackingEnabled() ? 'enabled' : 'disabled'
  const ownerType = config.ownerType ?? 'organization'
  return `Project target: ${config.owner} (${ownerType}) / ${config.repository} / Project #${config.projectNumber} "${config.projectTitle}" (${mode})`
}

/**
 * List the one-time setup a maintainer must complete for a user-owned Project.
 * @returns {string} Numbered, copy-pasteable setup guidance.
 */
export function projectSetupSteps() {
  const projectUrl = `https://github.com/users/${config.owner}/projects/${config.projectNumber}`
  return [
    `1. 打开 ${projectUrl}/settings，添加 Single select 字段 "${config.priorityField}" 与 Date 字段 "${config.startDateField}"。`,
    `2. 在同一个 Project 中补齐 Status 选项：${config.statuses.join(', ')}。`,
    `3. 创建仅含 project 权限的 token，并保存为仓库 secret DSH_PROJECT_TOKEN；GITHUB_TOKEN 无法读取用户级 Project。`,
    '4. 配置完成后运行 node .github/issue-management/policy.mjs doctor 复核。',
  ].join('\n')
}

/**
 * Check that Project tracking is disabled cleanly or that the configured Project is reachable.
 * @returns {Promise<{ok: boolean, errors: string[], notices: string[]}>} Diagnosis without throwing.
 */
export async function checkProjectConfiguration() {
  if (!projectTrackingEnabled()) {
    return {
      ok: true,
      errors: [],
      notices: [
        'Project 跟踪已禁用（config.json 的 projectsEnabled=false）。启用前请完成：\n' +
          projectSetupSteps(),
      ],
    }
  }
  try {
    const { project } = await readProject()
    return {
      ok: true,
      errors: [],
      notices: [`Project ${project.title} 可访问，字段与 Status 选项完整。`],
    }
  } catch (error) {
    return {
      ok: false,
      errors: [error instanceof Error ? error.message : String(error)],
      notices: [],
    }
  }
}

/**
 * Print the Project diagnosis, adding setup guidance for every failure.
 * @param {{write: (text: string) => void}} stream Output stream; defaults to stdout.
 * @returns {Promise<{ok: boolean, errors: string[], notices: string[]}>} Diagnosis result.
 */
export async function runProjectDoctor(stream = process.stdout) {
  const result = await checkProjectConfiguration()
  stream.write(`${projectSummary()}\n`)
  for (const notice of result.notices) stream.write(`notice: ${notice.replaceAll('\n', '\n        ')}\n`)
  for (const error of result.errors) stream.write(`error: ${error.replaceAll('\n', '\n       ')}\n`)
  if (!result.ok) stream.write(`hint:\n${projectSetupSteps()}\n`)
  return result
}
