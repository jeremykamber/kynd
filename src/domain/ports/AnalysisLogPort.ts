/**
 * The logging capability an application use case needs while it runs.
 *
 * A use case receives one logger for its run; it does not create the sink or
 * choose where entries go. Severity is expressed by the method name, and
 * `module` names the emitting unit inside the message so a shared run log stays
 * scannable. Implementations must not throw on write failure.
 */
export interface AnalysisLogPort {
  /** Fine-grained detail, usually disabled in production. */
  trace(module: string, message: string, data?: unknown): void;

  /** Normal progress. */
  info(module: string, message: string, data?: unknown): void;

  /** Recoverable deviation from the expected path. */
  warn(module: string, message: string, data?: unknown): void;

  /** A step failed; the run may still continue. */
  error(module: string, message: string, data?: unknown): void;
}
