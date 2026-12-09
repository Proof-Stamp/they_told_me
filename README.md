# They Told Me by ProofStamp

Keep your own verifiable copy of what you were told.

Live app: https://they-told-me.proofstamp.org

They Told Me is a small browser app for preserving customer-service call recordings, chat screenshots, or a mixed set of existing files. It keeps the originals on the user's device, creates a local SHA-256 manifest, obtains an independent RFC 3161 timestamp for that manifest digest, and downloads one `.proofstamp.zip` for later verification.

## What it proves

A successful verification establishes that:

1. every expected original in the package matches the SHA-256 recorded in `proof/proof.json`;
2. the exact bytes of `proof/proof.json` match the digest in the RFC 3161 timestamp request and response; and
3. the timestamp signature and the issuing authority's certificate chain satisfy the application's pinned trust policy.

It does **not** prove the conversation's actual date, participants, truth, completeness, or acceptance of an agreement. A timestamp obtained today does not prove an earlier date displayed inside a screenshot.

## Privacy and storage

There are no accounts, database, cloud proof history, analytics, or remote storage of user files or proof packages.

File contents, filenames, labels, previews, manifest generation, hashing, ZIP creation, downloads, and package verification run in the browser. Only an RFC 3161 timestamp request containing the manifest digest and protocol fields leaves the browser. The stateless Cloudflare Pages relay sends that query to FreeTSA first. A transport failure, rate limit, server error, or explicit RFC 3161 service failure triggers one attempt with CNX TSA when fallback issuance is enabled.

The relay accepts only `POST application/timestamp-query`, has bounded request and response sizes, and never receives original files. The browser Content Security Policy restricts network connections to the app's own origin. Cloudflare and the timestamp authorities can observe network metadata. CNX may retain the submitted digest and operational records under its [timestamp policy](https://tsa.cnx.net.kh/policy.html).

Anyone who receives the downloaded ZIP can read the originals inside it.

## Portable package

Both single-file and multi-file proofs use the same package:

```text
original/                         original files, byte-for-byte
proof/proof.json                  versioned collection manifest
proof/timestamp.tsq               RFC 3161 request
proof/timestamp.tsr               signed RFC 3161 response
certificates/                    public certificates for the issuing authority
ProofStamp.txt                    readable receipt
VERIFY.txt                        independent verification instructions
```

Original ZIP entries are stored without compression. Duplicate filenames remain distinct because the internal path includes selection order. FreeTSA packages keep their existing certificate paths. CNX packages contain a signer, intermediate and root certificate.

## Architecture

- Vite + TypeScript in the browser
- Web Crypto SHA-256
- RFC 3161 timestamps from FreeTSA, with CNX TSA as backup
- one stateless Cloudflare Pages Function at `/api/timestamp`
- no database, accounts, remote file storage, or proof history

The project uses JavaScript/TypeScript only. It has no Rust dependency or Rust/WASM build step.

## Development

Requirements:

- Node.js `>=24.15.0`
- npm `>=12.0.2`

Use the committed dependency lockfile for reproducible installs:

```bash
npm ci
npm test
npm run build
```

The live FreeTSA integration check is separate because it contacts an external service:

```bash
npm run test:freetsa
```

It sends a synthetic digest to FreeTSA and verifies the returned timestamp both in JavaScript and with the installed `openssl` CLI. The **FreeTSA health** workflow reports this check separately from the build and unit tests.

For local Cloudflare Pages + Functions development after installing dependencies:

```bash
npm run build
npm run pages:dev
```

For the same build-only Cloudflare Functions check used in CI:

```bash
mkdir -p .tmp && npx wrangler pages functions build functions --outfile .tmp/pages-worker.js
```

See [timestamp trust and independent verification](docs/VERIFICATION.md) and [Cloudflare Pages configuration](docs/DEPLOYMENT.md).

Before a public release, smoke-test the production flow and confirm the header links for **How it works** and **Privacy** open their corresponding disclosures, including when loading the page directly with `#how-it-works` or `#privacy`.

UI smoke-test checklist: confirm both file pickers have accessible names matching their visible actions; confirm the How it works and Privacy disclosures retain h2 semantics, support keyboard interaction and direct hash links; check that a valid file selection or drag-and-drop brings Create ProofStamp into view without moving keyboard focus, while invalid selections do not; check create, download, verify, damaged ZIP and repeat flows; inspect desktop/mobile and 200% zoom. Report untested behavior as NOT VERIFIED.

## Security

Please report security-sensitive issues privately rather than opening a public issue. See [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).
