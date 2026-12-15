// The connectors' one error class, apart from the registry so the approved consumer (service/consumers/connector.ts)
// can refuse with it without an import cycle.
/** A refusal with a fixed code and, at most, the name it is about (a connector, a tool or a secret reference). */
export class ConnectorRefusal extends Error {
  readonly code: string;
  readonly subject: string | undefined;
  /** A fixed sentence the command prints with the code, saying what to change. */
  readonly rule: string | undefined;
  readonly capBytes: number | undefined;
  readonly receivedBytes: number | undefined;
  /** For `connector-rate-limited`: whole seconds until the server said it may be tried again, when it said. */
  readonly retryAfterSeconds: number | undefined;
  constructor(code: string, subject?: string, rule?: string, bounds?: { capBytes?: number; receivedBytes?: number; retryAfterSeconds?: number | undefined }) {
    super(code);
    this.name = "ConnectorRefusal";
    this.code = code;
    this.subject = subject;
    this.rule = rule;
    this.capBytes = bounds?.capBytes;
    this.receivedBytes = bounds?.receivedBytes;
    this.retryAfterSeconds = bounds?.retryAfterSeconds;
  }
}
