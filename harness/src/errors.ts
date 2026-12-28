export class HarnessError extends Error {
  readonly code: string;
  readonly exitCode: number;

  constructor(code: string, message: string, exitCode = 2) {
    super(message);
    this.name = "HarnessError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

export function assertNever(value: never, message: string): never {
  throw new HarnessError("INTERNAL", `${message}: ${String(value)}`);
}
