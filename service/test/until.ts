/**
 * Waits until `check` holds, checking every 5 ms, and fails after `ms` (two seconds unless given) naming `what`.
 * The bound is time, never a count of ticks, so a slow database round trip inside the wait cannot outrun it.
 */
export async function until(check: () => boolean | Promise<boolean>, what = "condition", ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out after ${String(ms)} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
