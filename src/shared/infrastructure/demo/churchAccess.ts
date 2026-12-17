import { AsyncLocalStorage } from "node:async_hooks";

// Only direct request traffic can request optional index work. Timers,
// operator tools and cross-church scans default to no work, even when the
// scan was started by an HTTP request. Never take this flag from a client.
const access = new AsyncLocalStorage<boolean>();

export const withChurchAccess = <T>(action: () => T) => access.run(true, action);
export const withoutChurchAccess = <T>(action: () => T) => access.run(false, action);
export const isChurchAccess = () => access.getStore() === true;
