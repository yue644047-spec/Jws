export const start: (outboxRoot: string, device: string, width: number, height: number, intervalSeconds: number) => number;
export const stop: () => void;
export const status: () => string;
