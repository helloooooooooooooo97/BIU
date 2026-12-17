import type { CollectionUpdateOptions } from '@biu/type-file-system'
import {
  listSkillFilesAsync,
  listSkillFilesSync,
  readSkillFileAsync,
  readSkillFileBytesAsync,
  readSkillFileSync,
  replaceSkillFilesAsync,
  replaceSkillFilesSync,
  writeSkillFileAsync,
  writeSkillFileSync,
} from './store/files-ops.ts'
import {
  createSkillAsync,
  createSkillSync,
  getSkillAsync,
  getSkillSync,
  importSkillAsync,
  importSkillSync,
  listSkillsAsync,
  listSkillsSync,
  patchSkillAsync,
  patchSkillSync,
  putSkillAsync,
  putSkillSync,
  removeSkillAsync,
  removeSkillSync,
} from './store/record-ops.ts'
import { SkillStorageContext } from './store/storage-context.ts'
import {
  skillRoot,
  type SkillCreateInput,
  type SkillImportFile,
  type SkillImportInput,
  type SkillPatchInput,
  type SkillRecord,
  type SkillsStoreOptions,
} from './store/types-and-format.ts'

export {
  LEGACY_MIGRATED,
  parseFrontmatter,
  sanitizeSkillWorkspaceId,
  skillRoot,
  workspaceSkillRoot,
  type LegacySkillImport,
  type SkillImportFile,
  type SkillImportInput,
  type SkillRecord,
  type SkillsStoreOptions,
} from './store/types-and-format.ts'
export {
  assertSkillSourcePath,
  assertSkillSourcePathAsync,
  legacySkillImportsAsync,
  packSkillImport,
  packSkillImportAsync,
  writeFileAtomicAsync,
  writeFileAtomicSync,
} from './store/import-pack.ts'

export class SkillsStore {
  private readonly storage: SkillStorageContext

  constructor(root = skillRoot(), workspaceId?: string, options?: SkillsStoreOptions) {
    this.storage = new SkillStorageContext(root, workspaceId, options)
  }

  isBlobBacked(): boolean {
    return this.storage.isBlobBacked()
  }

  filesDir(id: string) {
    return this.storage.filesDir(id)
  }

  filesDirAsync(id: string) {
    return this.storage.filesDirAsync(id)
  }

  listFiles(id: string) {
    return listSkillFilesSync(this.storage, id)
  }

  listFilesAsync(id: string) {
    return listSkillFilesAsync(this.storage, id)
  }

  readFile(id: string, rel: string) {
    return readSkillFileSync(this.storage, id, rel)
  }

  readFileBytesAsync(id: string, rel: string): Promise<{ path: string; bytes: Buffer }> {
    return readSkillFileBytesAsync(this.storage, id, rel)
  }

  readFileAsync(id: string, rel: string) {
    return readSkillFileAsync(this.storage, id, rel)
  }

  writeFileAsync(id: string, rel: string, input: string | { content?: string; from?: string }) {
    return writeSkillFileAsync(this.storage, id, rel, input)
  }

  replaceFilesAsync(id: string, files: SkillImportFile[]) {
    return replaceSkillFilesAsync(this.storage, id, files)
  }

  writeFile(id: string, rel: string, input: string | { content?: string; from?: string }) {
    return writeSkillFileSync(this.storage, id, rel, input)
  }

  replaceFiles(id: string, files: SkillImportFile[]) {
    return replaceSkillFilesSync(this.storage, id, files)
  }

  list(): SkillRecord[] {
    return listSkillsSync(this.storage, (id) => this.storage.readFileRecord(id))
  }

  get(id: string) {
    return getSkillSync(this.storage, id)
  }

  listAsync(): Promise<SkillRecord[]> {
    return listSkillsAsync(this.storage)
  }

  getAsync(id: string): Promise<SkillRecord | null> {
    return getSkillAsync(this.storage, id)
  }

  put(record: SkillRecord, options?: CollectionUpdateOptions) {
    return putSkillSync(this.storage, record, options)
  }

  putAsync(record: SkillRecord, options?: CollectionUpdateOptions) {
    return putSkillAsync(this.storage, record, options)
  }

  create(input: SkillCreateInput) {
    return createSkillSync(this.storage, input)
  }

  createAsync(input: SkillCreateInput) {
    return createSkillAsync(this.storage, input)
  }

  import(input: SkillImportInput) {
    return importSkillSync(this.storage, input)
  }

  importAsync(input: SkillImportInput) {
    return importSkillAsync(this.storage, input)
  }

  patch(id: string, patch: SkillPatchInput, options?: CollectionUpdateOptions) {
    return patchSkillSync(this.storage, id, patch, options)
  }

  patchAsync(id: string, patch: SkillPatchInput, options?: CollectionUpdateOptions) {
    return patchSkillAsync(this.storage, id, patch, options)
  }

  remove(id: string) {
    return removeSkillSync(this.storage, id)
  }

  removeAsync(id: string) {
    return removeSkillAsync(this.storage, id)
  }
}
