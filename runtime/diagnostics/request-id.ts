export const isRequestId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9:-]{1,100}$/.test(value);

// Response headers are untrusted, so only a recognizable request identifier reaches public diagnostics.
export const publicRequestId = (value: unknown): string => isRequestId(value) ? value : 'unavailable';
