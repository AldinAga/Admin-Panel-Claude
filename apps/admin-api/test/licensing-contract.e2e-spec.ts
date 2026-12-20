// The Platform Kit's own licence contract, run against the @platform/licensing build this
// product has installed. It uses Jest's describe/it as they are.
//
// require() instead of import: this package resolves modules with "moduleResolution": "node",
// which does not read the "exports" map that exposes the ./contract subpath; Jest does.
const { runLicenseContract } = require('@platform/licensing/contract') as {
  runLicenseContract(t: {
    describe(name: string, fn: () => void): void;
    it(name: string, fn: () => void): void;
  }): void;
};

runLicenseContract({ describe, it });
