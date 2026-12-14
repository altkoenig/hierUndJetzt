export type ErrorCode = 'NOT_FOUND' | 'VALIDATION' | 'CONFLICT';

/** Fachlicher Fehler, der bis zur API-/MCP-Schicht durchgereicht wird. */
export class PetriNetError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'PetriNetError';
  }
}

export const notFound = (what: string) => new PetriNetError('NOT_FOUND', `${what} not found`);
export const invalid = (message: string, details?: unknown) =>
  new PetriNetError('VALIDATION', message, details);
export const conflict = (message: string, details?: unknown) =>
  new PetriNetError('CONFLICT', message, details);
