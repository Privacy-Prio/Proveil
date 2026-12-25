#!/usr/bin/env node
/* global process, console */
if (process.env.PROVEIL_RUN_REAL_E2E !== "1") {
  console.log(
    "Skipping real proof/attestation smoke test. Set PROVEIL_RUN_REAL_E2E=1 to run it against a configured API server.",
  );
  process.exit(0);
}

await import("./real-proof-attestation.e2e.mjs");
