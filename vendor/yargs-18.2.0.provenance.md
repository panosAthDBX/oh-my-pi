# Local yargs 18.2.0 package

This is a local source build, not the byte-identical npm registry tarball.

- Source: https://github.com/yargs/yargs/releases/tag/v18.2.0
- Source commit: e49b60aa1ab2bfe061a9ecd5d61f4c5130fe3e14
- Source downloaded via GitHub API archive for that exact commit.
- Package: yargs-18.2.0.tgz
- SHA-256: 08096b3117c92e520d5725909cd0bc10bd3672e59f89630a70a97a9047f0c3f4
- SHA-512 SRI: sha512-BCIk/bUmx4rjWLeeojz8ALZmxZehm6+OjLlY4lI0MYPLKqL6gTlEIYUhGvXx16yHgItbrXwus61S3iJyrrJ17g==

The corporate npm proxy denied the published yargs 18.2.0 tarball on its package-age policy. Direct npm access returned HTTP 503. The user explicitly requested 18.2.0 locally instead of a proposed 18.1.0 downgrade. No global proxy/security configuration was changed.

Build used TypeScript 5.9.3 and gts 5.3.1 downloaded from the existing corporate npm proxy. Both archives' SHA-512 integrities matched the official source's package-lock.json. The official tsconfig.json was used without edits: `node node_modules/typescript/bin/tsc --types node`; the explicit ambient-types selection excludes unrelated React DOM types from the OMP build environment. Packaging used `npm pack --ignore-scripts`. No upstream yargs source changes were made.

The root package.json overrides yargs to `file:vendor/yargs-18.2.0.tgz`; bun.lock pins its local archive integrity. Verification: frozen Bun install, actual installed package version 18.2.0, numeric argument parsing. No upstream full yargs test-suite claim is made.
