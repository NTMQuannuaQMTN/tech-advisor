/** Errors with user-facing messages. The CLI prints `message` (never stack traces with data) and exits nonzero. */
export class AppError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = new.target.name;
    this.exitCode = exitCode;
  }
}

export class InputError extends AppError {
  constructor(message: string) {
    super(message, 2);
  }
}
export class OutputExistsError extends AppError {}
export class ConfigError extends AppError {}
export class MissingCredentialsError extends AppError {}
/** A configured run limit (calls, cost, input size) would be exceeded. */
export class LlmLimitError extends AppError {}
/** The model returned output we could not parse/validate after bounded attempts, or refused. */
export class LlmOutputError extends AppError {}
/** A transient API failure persisted after bounded retries, or a non-retryable API error. */
export class LlmRequestError extends AppError {}
/** Final report failed programmatic validation. */
export class ReportValidationError extends AppError {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Report failed validation:\n- ${issues.join("\n- ")}`);
    this.issues = issues;
  }
}
