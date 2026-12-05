import type { AnalysisLogPort } from "@/domain/ports/AnalysisLogPort";

/**
 * A logger that discards every entry. Use it in tests that exercise behaviour
 * rather than log output, so a use case can run without a real log sink.
 */
export const silentLogger: AnalysisLogPort = {
  trace() {},
  info() {},
  warn() {},
  error() {},
};
