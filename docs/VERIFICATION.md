# Timestamp trust and independent verification

They Told Me uses RFC 3161 with FreeTSA as the primary authority and CNX TSA as backup. The relay sends the authority a SHA-256 digest of the saved manifest and standard request fields. Original files, filenames, labels and manifest content stay on the device.

## Browser verification policy

A timestamp is accepted only when all of these checks pass:

- the RFC 3161 response status is granted or granted-with-modifications;
- the request and response use SHA-256 for the message imprint;
- SHA-256 of the exact `proof/proof.json` bytes equals the request imprint;
- the response imprint equals the request imprint;
- the response returns the request nonce;
- a requested policy OID, if present, is unchanged;
- the signed time parses correctly;
- the issuing chain matches the authority's pinned trust policy;
- the chain and its certificates verify at the signed time;
- the actual CMS signing certificate has the time-stamping extended-key-usage OID; and
- the CMS timestamp signature verifies.

### FreeTSA

The exact signer and root certificate fingerprints are pinned. The signer must be issued by that root.

FreeTSA publishes the current TSA and CA certificate files and the SHA-256 hashes of those files. The live integration test downloads those files from FreeTSA, checks their published file hashes, parses the certificates, and then checks the DER-certificate fingerprints used by the browser trust policy.

Current values:

```text
FreeTSA-published TSA file SHA-256
8bfb0305bb64e2571ca507552ef3245cb1c2fee8728e0ff8689225081ea13467

FreeTSA-published CA file SHA-256
2151b61137ffa86bf664691ba67e7da0b19f98c758e3d228d5d8ebf27e044438

Pinned TSA certificate DER SHA-256
32e841a95cc1164101ffde41298ef2fc75c1c4372ef095e88a6bbd47dfb191fc

Pinned root certificate DER SHA-256
a6379e7cecc05faa3cbf076013d745e327bbbaa38c0b9af22469d4701d18aabc
```

A FreeTSA certificate rotation therefore fails closed until the replacement certificate files are independently reviewed and the pins are deliberately updated.

### CNX TSA

The app accepts the public endpoint's signer only when its certificate names `free.tsa.cnx.net.kh`, chains through the pinned TSA intermediate to the pinned CNX root, and the token carries [policy OID `1.3.6.1.4.1.66148.1.2.1`](https://tsa.cnx.net.kh/policy.html). The signer can renew under the same intermediate. A change to the accepted policy OID, intermediate or root requires review.

CNX publishes the [root and TSA intermediate certificates](https://crl.cnx.net.kh/) and the [root public-key pin](https://tsa.cnx.net.kh/validation.html). The app pins the exact certificate DER SHA-256 fingerprints below.

```text
CNX TSA intermediate: cdee9c02fa28244d2d525baf3b5990615458d243ab1b3fb5555a4fe0a69ff0d3
CNX root:             8dbd2540ac160c527584e0656b6b0e9636e91da0e70afe3c4bdee54175825479
```

## Revocation

The browser verifier does **not** perform OCSP or CRL revocation checks. Success results and `VERIFY.txt` disclose this. An independent verifier can check the issuing authority's published revocation information online.

## What can be checked offline

After a package has been downloaded, the app can verify the original-file hashes, exact manifest digest, timestamp signature, pinned certificates, certificate validity at the signed time, and request/response nonce offline.

An online service is needed only for a fresh revocation-status check or to obtain a new timestamp.

## Independent OpenSSL verification

Use the issuing authority named in `VERIFY.txt`. For FreeTSA, obtain the certificate files independently and compare their file SHA-256 values with the values FreeTSA publishes. For CNX, obtain `cnx_ca.crt` and `cnx_ica_tsa.crt` from the published certificate repository, and compare the root public-key hash against CNX's published pin. For older ZIPs whose instructions name no issuing authority, use the FreeTSA instructions included in the ZIP.

Then extract the ZIP and verify the saved query/response pair using the independently obtained certificate files:

```bash
openssl ts -verify \
  -in proof/timestamp.tsr \
  -queryfile proof/timestamp.tsq \
  -CAfile cacert.pem \
  -untrusted tsa.crt
```

Then verify the signed timestamp against the exact manifest bytes:

```bash
openssl ts -verify \
  -in proof/timestamp.tsr \
  -data proof/proof.json \
  -CAfile cacert.pem \
  -untrusted tsa.crt
```

For CNX, use `-CAfile cnx_ca.crt -untrusted cnx_ica_tsa.crt` in both commands. Both should report `Verification: OK` for an intact package.

These commands do not by themselves prove that every file under `original/` matches the manifest. Hash each original and compare its digest with the exact path and SHA-256 value in `proof/proof.json`.
