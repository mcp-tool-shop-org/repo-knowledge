/** Preserve standalone diagnostics and expose failures to the orchestrator. */
export function reportFailure(errors: string[] | undefined, message: string): void {
  console.error(message);
  errors?.push(message);
}
