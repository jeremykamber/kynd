/**
 * Shapes exchanged with the identity retrieval store (ID-RAG).
 *
 * A chunk is one slice of a persona's identity — a backstory paragraph or a
 * signal drawn from an interview transcript — tagged with the metadata that
 * retrieval and prompt formatting need. The store, its retrievers, and the
 * interview pipeline all speak this shape, so it lives in the domain rather
 * than in the adapter that happens to own the current implementation.
 */
export interface Chunk {
  id: string;
  personaId: string;
  text: string;
  chunkType: "backstory" | "interview";
  metadata: Record<string, unknown>; // emotionalTone, topic for backstory; signalTypes, sourceInterviewId for interview
}

/** One scored chunk returned by a similarity query. */
export interface RetrievalResult {
  chunk: Chunk;
  score: number;
}
