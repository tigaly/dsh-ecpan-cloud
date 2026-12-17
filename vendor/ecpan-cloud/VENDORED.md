# Vendored Ecpan cloud foundation

- Upstream snapshot: `D:\pi\ecpan-cloud`, commit `83b31239850381a04ecef7159ec16380663a8cc8`.
- Packages and versions: `@ecpan/cloud-contract@0.1.0`, `@ecpan/cloud-core@0.1.0`, `@ecpan/cloud-adapter-ecpan@0.1.0`.
- Contents: every file under the three packages' `src/`, plus their original `package.json` manifests. No test files or build outputs are vendored.
- Local adaptation: package imports inside the copied sources were rewritten to relative paths (`@ecpan/cloud-contract` and `@ecpan/cloud-core/download`). This makes the same sources runnable by Node unit tests and by esbuild without machine-specific `file:` dependencies.
- Distribution: esbuild inlines the used contract/core/adapter code into `lib/index.js`; the copied sources are included for provenance and audit, not resolved at runtime. The upstream directories are read-only inputs and were not modified.

License: the upstream `D:\pi\ecpan-cloud` packages were authored for this project (git history: all commits by the project's own assistant, no third-party sources) and carried a placeholder `UNLICENSED` field. With the project owner's explicit approval the vendored manifests are re-licensed **MIT** to match the root publishable package. The publishable package boundary is the root `@tigaly/dsh-ecpan-cloud` manifest; the vendored sources carry MIT accordingly.
