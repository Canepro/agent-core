/** Only the setting IDs supplied by the configuration reader are public diagnostics. */
export class SettingError extends Error {
  readonly settings: readonly string[];
  constructor(settings: readonly string[], message: string) {
    super(message);
    this.settings = settings;
  }
}

export function invalidSetting(name: string, detail: string, ...related: string[]) {
  return new SettingError([name, ...related], name + " " + detail);
}

/** A setting refusal with a fixed reason code, first in its message; it names settings, never values. */
export class SettingRefusal<Reason extends string = string> extends SettingError {
  readonly reason: Reason;
  constructor(reason: Reason, settings: readonly string[], detail: string) {
    super(settings, `${reason}: ${detail}`);
    this.reason = reason;
  }
}

const settingName = /^[A-Z][A-Z0-9_]{1,63}$/;

/** Any setting refusal, its reason a string: instanceof alone narrows the generic class to SettingRefusal<any>. */
function isRefusal(error: unknown): error is SettingRefusal {
  return error instanceof SettingRefusal;
}

/**
 * What a log line or a self-check result may carry of a refusal: its fixed reason and the names of the settings it
 * names, never a value. Nothing for any other error.
 */
export function refusalFields(error: unknown): { reason: string; settings: string[] } | undefined {
  if (!isRefusal(error)) return undefined;
  return { reason: error.reason, settings: error.settings.filter((name) => settingName.test(name)) };
}
