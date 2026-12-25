/**
 * Log a render failure a boundary caught, naming where: a caught error never
 * reaches the window's global error handlers.
 */
export function reportRenderError(error: unknown, where: string, componentStack?: string): void {
  console.error(`[${where}] failed to render:`, error, componentStack ?? '');
}
