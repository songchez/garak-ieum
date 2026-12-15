import { createEmptyProject, uid } from './project'
import { createTemplateProject } from './projectTemplates'
import { deleteStoredProject, importProjectBundle, loadProject, saveStoredProject } from './storage'
import type { Project } from './types'

const PROJECT_NAME_MAX = 512

/** The launcher navigates only after the new project has committed to local storage. */
export async function createLocalProject(templateId?: string): Promise<Project> {
  const project = templateId === undefined ? createEmptyProject() : createTemplateProject(templateId)
  await saveStoredProject({ project, assets: [] })
  return project
}

function projectName(name: string): string {
  const trimmed = name.trim()
  if (!trimmed || trimmed.length > PROJECT_NAME_MAX) throw new Error('프로젝트 이름은 1–512자여야 합니다.')
  return trimmed
}

/** Renames a saved project in place. The open editor is a different copy; call this from the launcher. */
export async function renameLocalProject(id: string, name: string): Promise<Project> {
  const stored = await loadProject(id)
  if (!stored) throw new Error('프로젝트를 찾지 못했습니다.')
  const next = projectName(name)
  if (stored.project.name === next) return stored.project
  const project = { ...stored.project, name: next }
  await saveStoredProject({ ...stored, project })
  return project
}

/** A new saved project with a new id. Clips and notes keep their ids; the copy does not share later edits. */
export async function duplicateLocalProject(id: string): Promise<Project> {
  const stored = await loadProject(id)
  if (!stored) throw new Error('프로젝트를 찾지 못했습니다.')
  const suffix = ' 사본'
  const base = stored.project.name.trim() || '이름 없는 프로젝트'
  const room = PROJECT_NAME_MAX - suffix.length
  const name = `${base.slice(0, Math.max(1, room))}${suffix}`
  const project = { ...stored.project, id: uid(), name }
  await saveStoredProject({ project, assets: stored.assets })
  return project
}

export async function deleteLocalProject(id: string): Promise<void> {
  await deleteStoredProject(id)
}

/** Import is always a new local project; original audio stays encoded until the editor needs it. */
export async function importAsNewLocalProject(file: Blob): Promise<Project> {
  const imported = await importProjectBundle(file)
  const project = { ...imported.project, id: uid() }
  await saveStoredProject({ project, assets: imported.assets })
  return project
}
