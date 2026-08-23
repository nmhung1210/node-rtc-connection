/**
 * Create a DOMException when the runtime provides one, falling back to Error
 * with a browser-compatible name in older/non-standard environments.
 */
export function createDOMException(message: string, name: string): Error {
  if (typeof DOMException === 'function') {
    return new DOMException(message, name);
  }
  const error = new Error(message);
  error.name = name;
  return error;
}
