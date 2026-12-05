import type { Chunk } from "../dtos/IdRagChunk";

/**
 * The slice of the identity retrieval store the interview pipeline needs.
 *
 * The pipeline builds chunks from a persona's backstory and from interview
 * signals, then hands them to the store for later retrieval during chat. It
 * does not query, format, or clear chunks, so those capabilities stay out of
 * this contract.
 */
export interface IdRagStorePort {
  /**
   * Splits `backstory` into chunks tagged with `personaId` and topic metadata.
   * @returns The chunks; empty when the backstory is empty or whitespace.
   */
  chunkBackstory(personaId: string, backstory: string): Chunk[];

  /**
   * Appends `chunks` to the chunks already stored for `personaId`.
   * A persona with no stored chunks starts from an empty list.
   */
  ingestChunks(personaId: string, chunks: Chunk[]): void;
}
