/**
 * Persona batches produced by generation runs, and which runs are still in
 * flight.
 *
 * Everything is persisted to IndexedDB under `persona-storage` with no
 * `partialize` and no `version`, so a shape change reaches stored data
 * unmigrated. `activeGenerationRunIds` is persisted deliberately: the
 * `PersonaProgressToaster` polls it after a reload to resume reporting
 * background runs, and entries are removed only when the toast settles or the
 * user cancels.
 *
 * Nothing here decides what a batch should contain. A settled run becomes a
 * batch through `persistPersonaBatchForRun` (see `@/lib/personaRunOutcome`),
 * which all the observation sites call instead of writing batches themselves;
 * `PersonaBatch.runId` is what keeps that to one write per run.
 *
 * `addBatch` does not change `activeBatchId`; navigation to a new batch is an
 * explicit user action. Mutations against an unknown batch or persona id are
 * no-ops.
 */

import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import { Persona } from '@/domain/entities/Persona'
import { indexedDBStorage } from '@/infrastructure/services/indexedDBStorage'

export type PersonaRunSource = 'description' | 'interviews' | 'survey'

export interface PersonaBatch {
  id: string
  label: string
  source: PersonaRunSource
  transcriptCount?: number
  createdAt: string
  personas: Persona[]
  /**
   * The generation run this batch is the outcome of. A run settles into exactly
   * one batch, so its presence is what stops a second observer (a stale poll, a
   * reloaded tab) from writing the same run again. Absent for batches that were
   * not produced by a run, such as the demo batch.
   */
  runId?: string
  /**
   * Set when the run failed. A failed run is still stored as a batch, with an
   * empty `personas`, so the list keeps a record of it: it used to leave
   * nothing behind at all, and a user could not tell that a batch had ever been
   * attempted, let alone why it died.
   */
  error?: string
}

interface PersonaStoreState {
  batches: PersonaBatch[]
  activeBatchId: string | null
  activeGenerationRunIds: string[]
  /**
   * Which pipeline each active run came from, so polling paths that only see
   * a run id (the toast, the generating page, failure handling) can still tell
   * a survey run from a description or interview run. Persisted with the run
   * ids so it survives a reload.
   */
  activeGenerationSources: Record<string, PersonaRunSource>

  addBatch: (batch: PersonaBatch) => void
  setActiveBatch: (id: string | null) => void
  removeBatch: (id: string) => void
  updateBatchLabel: (id: string, label: string) => void
  removePersona: (batchId: string, personaId: string) => void
  getActiveBatch: () => PersonaBatch | undefined
  /** Insert placeholder personas into the active batch after the reference persona */
  insertPersonasAfter: (batchId: string, afterPersonaId: string, personas: Persona[]) => void
  /** Update a specific persona in a batch (for replacing placeholders with real data) */
  updatePersona: (batchId: string, personaId: string, updates: Partial<Persona>) => void
  /** Track a generation runId for background toast polling, with its source */
  addActiveGeneration: (runId: string, source?: PersonaRunSource) => void
  removeActiveGeneration: (runId: string) => void
}

export const usePersonaStore = create<PersonaStoreState>()(
  persist(
    (set, get) => ({
      batches: [],
      activeBatchId: null,
      activeGenerationRunIds: [],
      activeGenerationSources: {},

      addBatch: (batch) =>
        set((state) => ({
          batches: [batch, ...state.batches],
          // Intentionally not activating the new batch: the user stays on the
          // batch list and navigates via the "View Batch" toast or a card.
        })),

      setActiveBatch: (id) => set({ activeBatchId: id }),

  removeBatch: (id) =>
    set((state) => ({
      batches: state.batches.filter((b) => b.id !== id),
      activeBatchId: state.activeBatchId === id ? null : state.activeBatchId,
    })),

  updateBatchLabel: (id, label) =>
    set((state) => ({
      batches: state.batches.map((b) =>
        b.id === id ? { ...b, label } : b,
      ),
    })),

  removePersona: (batchId, personaId) =>
    set((state) => ({
      batches: state.batches.map((b) =>
        b.id === batchId
          ? { ...b, personas: b.personas.filter((p) => p.id !== personaId) }
          : b,
      ),
    })),

      getActiveBatch: () => {
        const { batches, activeBatchId } = get()
        return batches.find((b) => b.id === activeBatchId)
      },

      insertPersonasAfter: (batchId, afterPersonaId, personas) =>
        set((state) => ({
          batches: state.batches.map((b) => {
            if (b.id !== batchId) return b
            const insertIdx = b.personas.findIndex((p) => p.id === afterPersonaId)
            if (insertIdx === -1) return b
            const updated = [...b.personas]
            updated.splice(insertIdx + 1, 0, ...personas)
            return { ...b, personas: updated }
          }),
        })),

      updatePersona: (batchId, personaId, updates) =>
        set((state) => ({
          batches: state.batches.map((b) => {
            if (b.id !== batchId) return b
            return {
              ...b,
              personas: b.personas.map((p) =>
                p.id === personaId ? { ...p, ...updates } : p,
              ),
            }
          }),
        })),

      addActiveGeneration: (runId, source) =>
        set((state) => ({
          activeGenerationRunIds: state.activeGenerationRunIds.includes(runId)
            ? state.activeGenerationRunIds
            : [...state.activeGenerationRunIds, runId],
          activeGenerationSources: source
            ? { ...state.activeGenerationSources, [runId]: source }
            : state.activeGenerationSources,
        })),

      removeActiveGeneration: (runId) => {
        set((state) => {
          const { [runId]: _removed, ...rest } = state.activeGenerationSources
          return {
            activeGenerationRunIds: state.activeGenerationRunIds.filter((id) => id !== runId),
            activeGenerationSources: rest,
          }
        })
      },
    }),
    {
      name: 'persona-storage',
      storage: createJSONStorage(() => indexedDBStorage),
    }
  )
)
