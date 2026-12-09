import {
  BlobReader,
  BlobWriter,
  TextReader,
  TextWriter,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipReader,
  ZipWriter,
} from "@zip.js/zip.js";
import { MAX_ARCHIVE_ENTRIES, MAX_PACKAGE_BYTES } from "./constants";
import { sha256Hex } from "./hash";
import { buildManifest, parseManifest, validateSelection } from "./manifest";
import type { CreatedProof, PackageVerificationResult, ProofManifest, SelectedFile, TimestampVerification } from "./model";
import { throwIfAborted } from "./operation-control";
import { createTimestampEvidence, verifyTimestamp } from "./timestamp";

const PROOF_JSON = "proof/proof.json";
const TSQ = "proof/timestamp.tsq";
const TSR = "proof/timestamp.tsr";
const RECEIPT = "ProofStamp.txt";
const VERIFY = "VERIFY.txt";
const REQUIRED_SUPPORT = [PROOF_JSON, TSQ, TSR, RECEIPT, VERIFY] as const;
const CERTIFICATE_FILES = {
  FreeTSA: ["certificates/freetsa-tsa.pem", "certificates/freetsa-root.pem"],
  "CNX TSA": ["certificates/cnx-tsa.pem", "certificates/cnx-root.pem", "certificates/cnx-intermediate.pem"],
} as const;

type TimestampCreation = Awaited<ReturnType<typeof createTimestampEvidence>>;
type PackageBlobBuilder = (
  selected: SelectedFile[],
  manifest: ProofManifest,
  manifestBytes: Uint8Array,
  timestamp: TimestampCreation,
  signal?: AbortSignal,
) => Promise<Blob>;

export interface CreateProofDependencies {
  buildManifest?: typeof buildManifest;
  createTimestampEvidence?: typeof createTimestampEvidence;
  buildPackageBlob?: PackageBlobBuilder;
}

function readableTime(date: Date): string {
  return new Intl.DateTimeFormat("en", {
    dateStyle: "medium",
    timeStyle: "long",
    timeZone: "UTC",
  }).format(date);
}

function certificateEntries(timestamp: TimestampVerification): [string, string][] {
  const [tsa, root, intermediate] = CERTIFICATE_FILES[timestamp.authority];
  const entries: [string, string][] = [[tsa, timestamp.tsaCertificatePem], [root, timestamp.caCertificatePem]];
  if (intermediate) {
    if (!timestamp.intermediateCertificatePem) throw new Error("Timestamp is missing its verified intermediate certificate.");
    entries.push([intermediate, timestamp.intermediateCertificatePem]);
  }
  return entries;
}

function receiptText(manifest: ProofManifest, timestamp: TimestampVerification): string {
  const count = manifest.files.length;
  const fileLines = manifest.files.map((file) => `- ${file.originalName} (${file.size} bytes)\n  SHA-256: ${file.sha256}`).join("\n");
  return `They Told Me by ProofStamp\n\nProof created\n${count === 1 ? "This file existed" : `These ${count} files existed`} by ${readableTime(timestamp.signedTime)}.\nTimestamp authority: ${timestamp.authority}\n\n${manifest.label ? `Label: ${manifest.label}\n\n` : ""}${fileLines}\n\nWhat this proves\nThe exact manifest and listed file bytes existed no later than the signed timestamp.\n\nWhat this does not prove\nIt does not prove when the conversation actually happened, who participated, whether the contents are true or complete, or whether anyone accepted an agreement.\n\nVerification\nOpen this .proofstamp.zip in They Told Me by ProofStamp, or read VERIFY.txt for independent checks.\n\nCreate your own ProofStamp:\nhttps://they-told-me.proofstamp.org\n`;
}

function verifyInstructions(authority: TimestampVerification["authority"]): string {
  const isCnx = authority === "CNX TSA";
  const trustInstructions = isCnx
    ? "Obtain cnx_ca.crt and cnx_ica_tsa.crt independently from https://crl.cnx.net.kh/. Check the root public-key pin published at https://tsa.cnx.net.kh/validation.html. The timestamp policy is published at https://tsa.cnx.net.kh/policy.html."
    : "Obtain tsa.crt and cacert.pem independently from https://www.freetsa.org/index_en.php and compare their SHA-256 file hashes with the values FreeTSA publishes there.";
  const caFile = isCnx ? "cnx_ca.crt" : "cacert.pem";
  const untrustedFile = isCnx ? "cnx_ica_tsa.crt" : "tsa.crt";

  return `They Told Me by ProofStamp — independent verification

This package contains the original files, a timestamped manifest, the RFC 3161 request/response, and public certificate copies for convenience.
Timestamp authority: ${authority}

IMPORTANT
Complete verification checks the signed timestamp against proof/proof.json and hashes every listed original.

1. Establish certificate trust independently

Do not trust certificates merely because they are inside this ZIP. ${trustInstructions}

2. Verify the RFC 3161 timestamp with OpenSSL

From the extracted package directory, with the independently obtained certificates available:

  openssl ts -verify -in proof/timestamp.tsr -queryfile proof/timestamp.tsq -CAfile ${caFile} -untrusted ${untrustedFile}
  openssl ts -verify -in proof/timestamp.tsr -data proof/proof.json -CAfile ${caFile} -untrusted ${untrustedFile}

Both commands should report Verification: OK.

3. Verify each original

Calculate SHA-256 for every file under original/ and compare it with the exact path and SHA-256 value in proof/proof.json. On common systems:

  sha256sum original/*

Or on macOS:

  shasum -a 256 original/*

Browser verifier trust policy
- The RFC 3161 response status, SHA-256 message imprint, request nonce, CMS signature, and pinned certificate chain are checked.
- Certificate validity is evaluated at the signed timestamp time.
- The timestamping extended-key-usage is required on the signer certificate.
- The browser verifier does not check certificate revocation.

Limits
The proof establishes existence and integrity by the signed time. It does not establish the conversation's actual date, participants, truth, completeness, or agreement. A timestamp obtained today does not prove an earlier date shown inside a screenshot.
`;
}

async function addBytes(writer: ZipWriter<Blob>, path: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  await writer.add(path, new Uint8ArrayReader(bytes), { level: 0 });
  throwIfAborted(signal);
}

async function buildPackageBlob(
  selected: SelectedFile[],
  manifest: ProofManifest,
  manifestBytes: Uint8Array,
  timestamp: TimestampCreation,
  signal?: AbortSignal,
): Promise<Blob> {
  throwIfAborted(signal);
  const zipWriter = new ZipWriter(new BlobWriter("application/zip"));
  for (let index = 0; index < selected.length; index += 1) {
    throwIfAborted(signal);
    await zipWriter.add(manifest.files[index].path, new BlobReader(selected[index].file), { level: 0 });
    throwIfAborted(signal);
  }
  await addBytes(zipWriter, PROOF_JSON, manifestBytes, signal);
  await addBytes(zipWriter, TSQ, timestamp.request, signal);
  await addBytes(zipWriter, TSR, timestamp.response, signal);
  throwIfAborted(signal);
  for (const [path, pem] of certificateEntries(timestamp.verification)) {
    await zipWriter.add(path, new TextReader(pem), { level: 0 });
    throwIfAborted(signal);
  }
  await zipWriter.add(RECEIPT, new TextReader(receiptText(manifest, timestamp.verification)), { level: 0 });
  throwIfAborted(signal);
  await zipWriter.add(VERIFY, new TextReader(verifyInstructions(timestamp.verification.authority)), { level: 0 });
  throwIfAborted(signal);
  const packageBlob = await zipWriter.close();
  throwIfAborted(signal);
  return packageBlob;
}

export async function createProofPackage(
  selected: SelectedFile[],
  label: string,
  signal?: AbortSignal,
  dependencies: CreateProofDependencies = {},
): Promise<CreatedProof & { transport: "direct" | "relay" }> {
  validateSelection(selected);
  throwIfAborted(signal);
  const manifestBuilder = dependencies.buildManifest ?? buildManifest;
  const timestampCreator = dependencies.createTimestampEvidence ?? createTimestampEvidence;
  const packageBuilder = dependencies.buildPackageBlob ?? buildPackageBlob;

  const { manifest, bytes: manifestBytes } = await manifestBuilder(selected, label, signal);
  throwIfAborted(signal);
  const timestamp = await timestampCreator(manifestBytes, signal);
  throwIfAborted(signal);
  const packageBlob = await packageBuilder(selected, manifest, manifestBytes, timestamp, signal);
  throwIfAborted(signal);
  if (packageBlob.size > MAX_PACKAGE_BYTES) throw new Error("The completed proof package exceeds the supported size limit.");

  return {
    manifest,
    manifestBytes,
    timestampRequest: timestamp.request,
    timestampResponse: timestamp.response,
    timestamp: timestamp.verification,
    packageBlob,
    transport: timestamp.transport,
  };
}

type EntryLike = {
  filename: string;
  directory?: boolean;
  uncompressedSize?: number;
  getData?: (writer: unknown, options?: Record<string, unknown>) => Promise<unknown>;
};

async function readBytes(entry: EntryLike): Promise<Uint8Array> {
  if (!entry.getData) throw new Error(`Archive entry ${entry.filename} has no file data.`);
  const value = await entry.getData(new Uint8ArrayWriter(), {
    checkCrc32: true,
    checkOverlappingEntry: true,
    strictness: "strict",
  });
  if (!(value instanceof Uint8Array)) throw new Error(`Could not read ${entry.filename}.`);
  return value;
}

async function readText(entry: EntryLike): Promise<string> {
  if (!entry.getData) throw new Error(`Archive entry ${entry.filename} has no file data.`);
  const value = await entry.getData(new TextWriter(), {
    checkCrc32: true,
    checkOverlappingEntry: true,
    strictness: "strict",
  });
  if (typeof value !== "string") throw new Error(`Could not read ${entry.filename}.`);
  return value;
}

function packageDamaged(message: string, details?: string[]): PackageVerificationResult {
  return { status: "package-damaged", message, details };
}

export type TimestampVerifier = (data: Uint8Array, request: Uint8Array, response: Uint8Array) => Promise<TimestampVerification>;

export async function verifyProofPackage(blob: Blob, timestampVerifier: TimestampVerifier = verifyTimestamp): Promise<PackageVerificationResult> {
  if (blob.size === 0 || blob.size > MAX_PACKAGE_BYTES) return packageDamaged("Package is empty or larger than the supported limit.");

  const reader = new ZipReader(new BlobReader(blob), {
    strictness: "strict",
    checkCrc32: true,
    checkOverlappingEntry: true,
  });

  try {
    const rawEntries = (await reader.getEntries({ strictness: "strict" })) as unknown as EntryLike[];
    const entries = rawEntries.filter((entry) => !entry.directory);
    if (entries.length > MAX_ARCHIVE_ENTRIES) return packageDamaged("Package contains too many entries.");

    const byName = new Map<string, EntryLike>();
    let declaredUncompressed = 0;
    for (const entry of entries) {
      if (!entry.filename || entry.filename.startsWith("/") || entry.filename.includes("\\") || entry.filename.split("/").includes("..")) {
        return packageDamaged("Package contains an unsafe path.");
      }
      if (byName.has(entry.filename)) return packageDamaged("Package contains a duplicate archive entry.");
      byName.set(entry.filename, entry);
      declaredUncompressed += entry.uncompressedSize ?? 0;
      if (declaredUncompressed > MAX_PACKAGE_BYTES) return packageDamaged("Package expands beyond the supported limit.");
    }

    const authority = byName.has(CERTIFICATE_FILES["CNX TSA"][0]) ? "CNX TSA" : "FreeTSA";
    const requiredFiles = [...REQUIRED_SUPPORT, ...CERTIFICATE_FILES[authority]];
    for (const required of requiredFiles) {
      if (!byName.has(required)) return packageDamaged(`Package is missing ${required}.`);
    }

    let manifestBytes: Uint8Array;
    let requestBytes: Uint8Array;
    let responseBytes: Uint8Array;
    let manifest: ProofManifest;
    try {
      manifestBytes = await readBytes(byName.get(PROOF_JSON)!);
      requestBytes = await readBytes(byName.get(TSQ)!);
      responseBytes = await readBytes(byName.get(TSR)!);
      manifest = parseManifest(manifestBytes);
    } catch (error) {
      return packageDamaged("The proof manifest or timestamp files are damaged.", [error instanceof Error ? error.message : String(error)]);
    }

    const allowed = new Set<string>([...requiredFiles, ...manifest.files.map((file) => file.path)]);
    for (const name of byName.keys()) {
      if (!allowed.has(name)) return packageDamaged(`Package contains an unexpected file: ${name}`);
    }
    for (const file of manifest.files) {
      if (!byName.has(file.path)) return packageDamaged(`Package is missing an expected original: ${file.originalName}`);
    }

    const mismatches: string[] = [];
    for (const file of manifest.files) {
      let original: Uint8Array;
      try {
        original = await readBytes(byName.get(file.path)!);
      } catch (error) {
        return packageDamaged(`Could not safely read ${file.originalName}.`, [error instanceof Error ? error.message : String(error)]);
      }
      if (original.byteLength !== file.size || (await sha256Hex(original)) !== file.sha256) mismatches.push(file.originalName);
    }
    if (mismatches.length) {
      return {
        status: "file-mismatch",
        message: mismatches.length === 1 ? "File does not match the saved proof." : `${mismatches.length} files do not match the saved proof.`,
        fileCount: manifest.files.length,
        details: mismatches,
      };
    }

    let timestamp: TimestampVerification;
    try {
      timestamp = await timestampVerifier(manifestBytes, requestBytes, responseBytes);
    } catch (error) {
      return {
        status: "timestamp-unverified",
        message: "Timestamp could not be verified.",
        fileCount: manifest.files.length,
        details: [error instanceof Error ? error.message : String(error)],
      };
    }

    try {
      if (timestamp.authority !== authority) {
        return packageDamaged("Package certificate files do not match the verified timestamp authority.");
      }
      for (const [path, pem] of certificateEntries(timestamp)) {
        if (await readText(byName.get(path)!) !== pem) {
          return packageDamaged("Package certificates do not match the certificates carried by the validated timestamp response.");
        }
      }
    } catch (error) {
      return packageDamaged("Package certificate files are damaged.", [error instanceof Error ? error.message : String(error)]);
    }

    return {
      status: "verified",
      message: manifest.files.length === 1 ? "Verified. The file matches this ProofStamp." : `Verified. All ${manifest.files.length} files match this ProofStamp.`,
      signedTime: timestamp.signedTime,
      fileCount: manifest.files.length,
      details: [`Timestamp signature and pinned ${timestamp.authority} certificate trust policy passed.`, "Revocation was not checked by the browser verifier."],
    };
  } catch (error) {
    return packageDamaged("Package incomplete or damaged.", [error instanceof Error ? error.message : String(error)]);
  } finally {
    await reader.close().catch(() => undefined);
  }
}
