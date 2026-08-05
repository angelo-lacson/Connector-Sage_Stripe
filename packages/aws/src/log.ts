/**
 * Structured JSON logging to stdout, matching the reference project so the same
 * CloudWatch metric filters and Slack alarms work here.
 *
 * The `event` field is the contract: metric filters in `template.yaml` match on
 * `{ $.event = "..." }`, so renaming one silently breaks an alarm. Treat these
 * strings as an interface, not as prose.
 */

type Fields = Record<string, unknown>;

function emit(level: 'INFO' | 'WARNING' | 'ERROR', event: string, fields: Fields): void {
  // eslint-disable-next-line no-console
  console.log(JSON.stringify({ level, event, ...fields }));
}

export const log = {
  info: (event: string, fields: Fields = {}): void => emit('INFO', event, fields),
  warn: (event: string, fields: Fields = {}): void => emit('WARNING', event, fields),
  error: (event: string, fields: Fields = {}): void => emit('ERROR', event, fields),
};
