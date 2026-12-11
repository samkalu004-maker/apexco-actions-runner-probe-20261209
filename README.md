# APEXCO isolated CI validation mirror

This is a temporary **public** validation copy used to diagnose and resolve GitHub Actions runner and build issues for APEXCO PR #83.

## Contents
- Sanitized Solana Anchor/Rust program manifests, source and local-validator tests.
- Sanitized Node source, tests, package manifest and generated lockfile.
- Separate GitHub Actions workflows for Rust/Anchor and Node validation.

## Safety and scope
- No wallet private keys, seed phrases, .env files, API credentials, deployment secrets or live runtime state are included.
- This repository is a test mirror, not the canonical APEXCO repository.
- Changes validated here must be transferred back to samkalu004-maker/Apexco PR #83 and tested there before merge.
- No Devnet deployment, signing, transaction submission, or Mainnet execution is performed by these workflows.

The original APEXCO repository and PR remain the source of truth.
