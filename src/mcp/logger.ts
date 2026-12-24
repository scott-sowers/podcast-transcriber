export type LogFields = Record<string, string | number | boolean | undefined>;

export interface Logger {
  info(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

/**
 * One JSON object per line. Callers pass short, allow-listed fields only (route, status,
 * tool name, duration, error class): never URLs with query strings, headers, query text or documents.
 */
export const jsonLogger: Logger = {
  info: (event, fields) => console.log(JSON.stringify({ level: "info", event, ...fields })),
  error: (event, fields) => console.error(JSON.stringify({ level: "error", event, ...fields }))
};

export const silentLogger: Logger = { info: () => undefined, error: () => undefined };
