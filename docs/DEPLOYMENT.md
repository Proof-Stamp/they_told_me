# Cloudflare Pages configuration

This project is designed for Cloudflare Pages with a single Pages Function for RFC 3161 transport. It has no database, KV, Durable Object, R2 bucket, account system, or storage binding.

## Build settings

Use these repository settings for a Pages project:

```text
Root directory:          repository root
Install command:         npm ci
Build command:           npm run build
Build output directory:  dist
Functions directory:     functions
```

`npm run build` runs TypeScript checking and then Vite. Vite emits the static site into `dist`.

The Pages Function source is `functions/api/timestamp.ts`, which maps to `/api/timestamp`. It is stateless and only forwards bounded RFC 3161 timestamp queries to FreeTSA or the CNX TSA backup. The function enforces request and response size limits as it reads streams.

## Production and previews

The stable production hostname is:

```text
https://they-told-me.proofstamp.org
```

Cloudflare Pages branch and commit previews use temporary `*.they-told-me.pages.dev` addresses. Product copy that invites a user to bookmark or add the app to a home screen is intentionally restricted to the stable production hostname.

Do not treat a temporary preview URL as the production address.

### Turn off new CNX timestamps

CNX fallback issuance is enabled by default. To suspend it, set the runtime variable `CNX_TSA_ENABLED` to `false` for the matching Cloudflare Pages environment and deploy the current build. The relay will contact FreeTSA only. The same build continues to verify existing CNX ZIPs in the browser. To resume CNX issuance, remove the variable and deploy again. [Cloudflare Pages environment variables](https://developers.cloudflare.com/pages/functions/bindings/#environment-variables)

Use this switch to suspend CNX issuance after CNX ZIPs have been issued. Builds from before CNX support cannot verify those ZIPs in the app.

## Local Pages runtime

After dependencies are installed with `npm ci`:

```bash
npm run build
npm run pages:dev
```

That runs `wrangler pages dev dist`, serving the static `dist` output together with the repository's `functions/` routes.

For an additional build-only check of the Functions bundle:

```bash
mkdir -p .tmp && npx wrangler pages functions build functions --outfile .tmp/pages-worker.js
```

The CI workflow runs this command without deploying anything.

## Network behavior

Creation posts one small RFC 3161 timestamp query to the same-origin `/api/timestamp` route. The Pages Function gives FreeTSA up to eight seconds. With fallback enabled, it tries CNX TSA once following a connection failure, timeout, HTTP 429, HTTP 5xx, or a timestamp reply reporting `timeNotAvailable` or `systemFailure`. CNX has a twelve-second deadline. Original file bytes, filenames, labels, previews, the manifest, and the ZIP stay on the device.

The browser Content Security Policy restricts `connect-src` to the app's own origin. Cloudflare and the authorities reached by the relay can observe network metadata. The function does not log or persist request or response bodies. Hosting and timestamp provider policies govern their own processing and retention.

## Deployment boundary

Routine tests build the Pages output but do not run `wrangler pages deploy`. Production deployment should remain an explicit release action through the configured Cloudflare Pages project.
