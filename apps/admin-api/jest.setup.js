// Jest's node environment hands specs the host's structuredClone, which builds objects on the
// host's Object.prototype. @platform/licensing 0.5.1 clones a licence-check payload with it and
// then canonicalize() rejects the clone as a "non-plain object". Production Node has one realm
// and is unaffected. Licence-check payloads are plain JSON, so a JSON round trip is equivalent
// here and builds the objects in the spec's own realm.
globalThis.structuredClone = (value) => JSON.parse(JSON.stringify(value));
