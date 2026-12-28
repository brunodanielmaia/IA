export class HarnessError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "HarnessError";
    this.code = code;
  }
}

export function assertNever(value: never, message: string): never {
  throw new HarnessError("INTERNAL", `${message}: ${String(value)}`);
}
