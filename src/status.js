// Lets any module show a message in the status bar without importing main.js
// (which would be circular). main.js registers the real implementation.
let handler = null;
export function setStatusHandler(fn) { handler = fn; }
export function showStatus(msg, timeoutMs = 4000) { handler?.(msg, timeoutMs); }
