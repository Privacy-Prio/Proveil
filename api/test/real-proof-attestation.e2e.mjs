/* global process, console, fetch, AbortController, setTimeout, clearTimeout */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { createRequire } from "module";
import { spawn } from "child_process";

const require = createRequire(import.meta.url);
const PROOF_TYPE = "age_over_18";
const API_BASE_URL = process.env.PROVEIL_API_URL || "http://127.0.0.1:3001";
const REQUEST_TIMEOUT_MS = 180_000;
const API_START_TIMEOUT_MS = 30_000;
const API_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CIRCUIT_BUILD_PATH = path.resolve(API_DIR, "../circuits/build");

let apiProcess;

function fail(message) {
  throw new Error(message);
}

function assert(condition, message) {
  if (!condition) fail(message);
}

async function requestJson(pathname, init = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${API_BASE_URL}${pathname}`, {
      ...init,
      headers: { "Content-Type": "application/json", ...(init.headers || {}) },
      signal: controller.signal,
    });
    const text = await response.text();
    let body;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      body = text;
    }
    return { response, body };
  } catch (error) {
    if (error?.name === "AbortError") {
      fail(`Request timed out after ${REQUEST_TIMEOUT_MS}ms: ${pathname}`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function tryHealth() {
  try {
    const health = await requestJson("/api/health");
    if (health.response.ok && health.body.status === "ok") return health;
    return null;
  } catch {
    return null;
  }
}

async function ensureApi() {
  let health = await tryHealth();
  if (health) return health;

  if (process.env.PROVEIL_API_URL) {
    fail(`Cannot reach ProVeil API at ${API_BASE_URL}. Start it before running this smoke test.`);
  }

  assert(
    process.env.CONTRACT_ID && process.env.VERIFIER_SECRET_KEY,
    "Set CONTRACT_ID and VERIFIER_SECRET_KEY (and PROVEIL_RUN_REAL_E2E=1) to run the real proof/attestation smoke test.",
  );

  apiProcess = spawn(
    process.execPath,
    ["-r", "ts-node/register", "src/index.ts"],
    {
      cwd: API_DIR,
      env: { ...process.env, NODE_ENV: "development" },
      stdio: "inherit",
    },
  );

  const deadline = Date.now() + API_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (apiProcess.exitCode !== null) {
      fail(`ProVeil API exited before becoming healthy (exit code ${apiProcess.exitCode}).`);
    }
    health = await tryHealth();
    if (health) return health;
    await new Promise(resolve => setTimeout(resolve, 500));
  }

  fail(`Timed out waiting for ProVeil API at ${API_BASE_URL}.`);
}

function stopApi() {
  if (apiProcess && apiProcess.exitCode === null) {
    apiProcess.kill("SIGTERM");
  }
}

async function waitForTransaction(server, rpc, txHash) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const transaction = await server.getTransaction(txHash);
    if (transaction.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return transaction;
    }
    if (transaction.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) {
      fail(`Attestation transaction ${txHash} was not successful: ${transaction.status}`);
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  fail(`Timed out waiting for attestation transaction ${txHash}.`);
}

async function main() {
  const circuitDir = path.join(CIRCUIT_BUILD_PATH, PROOF_TYPE);
  const artifacts = [
    path.join(circuitDir, `${PROOF_TYPE}_js`, `${PROOF_TYPE}.wasm`),
    path.join(circuitDir, `${PROOF_TYPE}_final.zkey`),
    path.join(circuitDir, "verification_key.json"),
  ];
  const missing = artifacts.filter((file) => !fs.existsSync(file));
  assert(
    missing.length === 0,
    `Missing real circuit artifacts for ${PROOF_TYPE}: ${missing.join(", ")}. Build or restore circuits/build before running the real E2E test.`,
  );

  const StellarSdk = require("@stellar/stellar-sdk");
  const { Keypair, rpc } = StellarSdk;
  const health = await ensureApi();

  assert(
    health.response.ok && health.body.status === "ok",
    `API health check failed at ${API_BASE_URL}: ${health.response.status} ${JSON.stringify(health.body)}`,
  );
  assert(
    typeof health.body.contractId === "string" && health.body.contractId.length > 0,
    "API server is not configured with CONTRACT_ID",
  );

  const expectedContractId = process.env.CONTRACT_ID;
  if (expectedContractId) {
    assert(
      health.body.contractId === expectedContractId,
      `API is using contract ${health.body.contractId}, expected ${expectedContractId}`,
    );
  }

  const walletAddress = Keypair.random().publicKey();
  const proof = await requestJson("/api/prove", {
    method: "POST",
    body: JSON.stringify({
      proofType: PROOF_TYPE,
      walletAddress,
      data: { birthdate: "631152000" },
    }),
  });

  assert(
    proof.response.status === 200,
    `Proof generation/attestation failed (${proof.response.status}): ${JSON.stringify(proof.body)}`,
  );
  assert(proof.body.success === true, "Proof response did not report success");
  assert(proof.body.proofType === PROOF_TYPE, "Proof response proofType mismatch");
  assert(proof.body.walletAddress === walletAddress, "Proof response wallet mismatch");
  assert(Array.isArray(proof.body.publicSignals), "Proof response missing publicSignals");
  assert(proof.body.publicSignals[0] === "1", "Real circuit did not return valid=1");
  assert(
    typeof proof.body.txHash === "string" && /^[0-9a-f]{64}$/.test(proof.body.txHash),
    "Proof response missing a valid Stellar transaction hash",
  );

  const server = new rpc.Server(
    process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org",
  );
  await waitForTransaction(server, rpc, proof.body.txHash);

  const verified = await requestJson(`/api/verify/${walletAddress}/${PROOF_TYPE}`);
  assert(
    verified.response.ok &&
      verified.body.wallet === walletAddress &&
      verified.body.proofType === PROOF_TYPE &&
      verified.body.verified === true,
    `Attestation query did not return verified=true: ${JSON.stringify(verified.body)}`,
  );

  const rejectedWallet = Keypair.random().publicKey();
  const rejected = await requestJson("/api/prove", {
    method: "POST",
    body: JSON.stringify({
      proofType: PROOF_TYPE,
      walletAddress: rejectedWallet,
      data: { birthdate: String(Math.floor(Date.now() / 1000) - 86400) },
    }),
  });
  assert(
    rejected.response.status === 400 &&
      rejected.body.success === false &&
      typeof rejected.body.error === "string" &&
      /compliance requirement not satisfied/i.test(rejected.body.error),
    `Underage proof should be rejected by the real circuit with 400: ${rejected.response.status} ${JSON.stringify(rejected.body)}`,
  );
  assert(!rejected.body.txHash, "Rejected proof unexpectedly returned a transaction hash");

  const rejectedVerification = await requestJson(`/api/verify/${rejectedWallet}/${PROOF_TYPE}`);
  assert(
    rejectedVerification.response.ok && rejectedVerification.body.verified === false,
    `Rejected proof created an attestation: ${JSON.stringify(rejectedVerification.body)}`,
  );

  console.log(
    JSON.stringify(
      {
        ok: true,
        proofType: PROOF_TYPE,
        walletAddress,
        txHash: proof.body.txHash,
        publicSignals: proof.body.publicSignals,
        rejectedWallet,
      },
      null,
      2,
    ),
  );
}

process.on("SIGINT", () => {
  stopApi();
  process.exit(130);
});

main()
  .catch((error) => {
    console.error(`Real E2E proof/attestation failed: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(stopApi);
