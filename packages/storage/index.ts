// SPDX-License-Identifier: Apache-2.0

// markview-brain v2 storage — Dexie schema, Yjs binding, ingest pipeline,
// FSAccess directory handle persistence. Browser-side, no server.

// Types + frontmatter shape
export {
  type Tier,
  TIERS,
  isTier,
  type VaultFrontmatter,
  type VaultTint,
  type ClaudeSessionExtras,
  type VaultDoc,
  type VaultEmbedding,
} from "./schema";

// Dexie database (singleton + named instances for tests)
export {
  DB_NAME,
  DB_VERSION,
  MarkviewDB,
  getDB,
  openNamedDB,
  _resetDBForTests,
  type YjsSnapshotLogRow,
} from "./dexie-schema";

// VaultStore (Solid-friendly reactive surface)
export {
  VaultStore,
  getVaultStore,
  setVaultStoreResolver,
  _resetStoreForTests,
  type ListFilter,
  type VaultStoreOptions,
} from "./vault-store";

// FSAccess directory handle (Chrome 86+ structured-clone persistence)
export {
  requestVaultDir,
  getVaultDir,
  reconnectVaultDir,
  revokeVaultDir,
  fsAccessSupported,
  putHandleForWorkspace,
  getHandleForWorkspace,
  reconnectHandleForWorkspace,
  deleteHandleForWorkspace,
  type VaultDirHandle,
  type RequestVaultDirOptions,
} from "./fsacc";

// Multi-workspace registry (per-workspace folder + Dexie DB)
export {
  WorkspacesManager,
  getWorkspacesManager,
  _resetWorkspacesForTests,
  _setWorkspacesManagerForTests,
  DEFAULT_WORKSPACE_ID,
  ACTIVE_LS_KEY,
  REGISTRY_DB_NAME,
  type Workspace,
  type WorkspaceChangeEvent,
} from "./workspaces";

// Ingest pipeline (md/txt parsers ship; docx/pdf/csv/xlsx/udf throw "v1 not yet")
export {
  INGEST_ACCEPT,
  extOf,
  isIngestable,
  parseFrontmatter,
  parseFile,
  parseFiles,
  renderWithFrontmatter,
  type IngestBatch,
} from "./ingest";

// Embeddings (multilingual-e5-small via transformers.js, int8 quantized)
export {
  quantizeInt8,
  dequantizeInt8,
  embedDocs,
  removeDocEmbeddings,
  preloadEmbedder,
  EMBEDDING_DEFAULT_MODEL,
  type QuantizedVec,
  type EmbedDocsOptions,
} from "./embeddings";

// TF-IDF (CPU fallback until tfidfSpMV WGSL kernel takes over)
export {
  tokenize,
  buildTfidfIndex,
  queryTfidf,
  clearTfidfIndex,
  type BuildTfidfOptions,
  type TfidfHit,
} from "./tfidf";

// Yjs CRDT binding (lazy Y.Doc per VaultDoc, snapshot on idle)
export {
  bindDocToYjs,
  flushDocYjs,
  getDocYjsState,
  unbindDoc,
  readYDocContent,
  listSnapshots,
  restoreSnapshot,
  appendSnapshotLog,
  LOG_LIMIT,
  _resetBindingsForTests,
  _resetSnapshotHistoryForTests,
  type SnapshotRecord,
} from "./yjs-binding";

// Demo seed — 20 connected docs for the empty-state "Try with demo data" CTA
export {
  seedDemo,
  DEMO_SEED_COUNT,
} from "./seed-demo";

// KVKK Madde 11 live deletion adapter — wires Themis's pure engine
// (`@markview/veil/executeKVKKDeletion`) to the real Dexie + Yjs +
// embeddings + audit JSONL surface. The component
// `apps/web/src/components/davakasasi/DataDeletionRequest.tsx` instantiates
// this in production; tests can pass a stub `fetchImpl`.
export {
  createLiveDeletionContext,
  liveFindDocsBySubject,
  liveTombstoneDoc,
  liveRemoveEmbeddings,
  liveAppendAuditRow,
  AUDIT_APPEND_PATH,
  type CreateLiveDeletionContextOpts,
} from "./kvkk-deletion-adapter";
