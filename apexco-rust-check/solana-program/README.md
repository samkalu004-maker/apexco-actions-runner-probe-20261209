# APEXCO Solana Profit Guard (isolated)

This Anchor workspace is isolated from the production scanner, worker, exchange
clients, wallet configuration, and execution path. It is not deployed and does
not enable live execution.

## Implemented source scope

- Raydium CPMM: exact-input guarded swap and two-pool WSOL -> SPL token -> WSOL
  round trip, with measured intermediate-token deltas and a final WSOL balance
  floor.
- Raydium CLMM: SwapV2 CPI adapter, currently classic SPL Token only. It
  validates the pool owner/discriminator, config and observation links, mint
  and vault mapping, requires both vault token-account authorities to equal
  the pool-state PDA, validates user token-account ownership, and checks
  tick-array/optional bitmap-extension ownership, discriminator, pool
  association and PDA.
- Meteora DLMM: legacy exact-input swap CPI adapter, classic SPL only. It
  validates LbPair layout/status/mints/reserves/oracle, token-program flags,
  bin-array ownership/discriminator/pool/PDA/order, default bitmap bits, and
  optional bitmap-extension ownership/discriminator/pool/PDA/bit mapping.
- Orca Whirlpool: legacy exact-input swap CPI adapter, classic SPL only.
  It validates Whirlpool layout, mint/vault mapping, canonical oracle PDA and
  oracle state where initialized, plus three fixed-size tick arrays by owner,
  discriminator, pool association, start index and PDA. The oracle is passed
  writable to support adaptive-fee pools.
- Mixed-DEX round trip: both Meteora -> Orca and Orca -> Meteora orders are
  supported. Both pools are checked before execution; only the measured
  first-leg intermediate-token delta is spent by leg two. The final WSOL
  balance is checked against a net-profit floor plus caller-supplied network,
  priority-fee and Jito-tip budgets. A failed second CPI or failed final floor
  reverts the transaction.
- Native SOL wrap/unwrap handlers use the canonical WSOL mint and an existing
  wallet-owned WSOL account.
- ProgramTest local-validator tests use test-only mock token and DEX processors
  to exercise both mixed-route orders, reject invalid Meteora pool/bin-array
  and Orca tick-array accounts, and verify rollback when the second DEX CPI
  fails. These mocks test APEXCO account plumbing and transaction atomicity;
  they do not execute the real Raydium, Meteora or Orca binaries.

## Explicit limitations

- Mixed-DEX dispatch currently supports Meteora <-> Orca only. CPMM and CLMM
  adapters are not yet composable in that dispatcher. CPMM has a separate
  two-pool round-trip handler; CLMM currently has a guarded single-swap handler.
- Meteora reserve token-account authority semantics are not independently
  verified against the deployed program. The public DLMM program is not
  open-source; reserve PDA derivation and LbPair links alone are insufficient
  evidence of the SPL token-account authority. Do not treat Meteora CPI as
  release-ready until this is confirmed from authoritative protocol evidence
  and a real Devnet simulation.
- CLMM and Orca use fixed-size initialized tick arrays; Orca dynamic tick arrays
  are not supported.
- Pump.fun bonding-curve/PumpSwap execution, FOMO, and GMGN are not implemented
  as guarded on-chain adapters. GMGN remains discovery-only; FOMO has no
  verified program/IDL integration in this workspace.
- The new CLMM, Meteora and Orca adapters are classic-SPL-only. Token-2022
  pools, transfer hooks and transfer-fee accounting are not supported.
- Fee/tip budgets are caller-supplied upper bounds, not runtime-measured costs.
  Rent, account creation, transfer fees and other costs are not fully accounted
  for. The guard is denominated in WSOL lamports and is not a net USD guarantee.
- The mixed dispatcher is a WSOL token-account round trip; wrap/unwrap handlers
  exist separately and are not automatically folded into the same instruction.
- Real-pool integration tests against actual protocol binaries, independent
  layout/IDL review, and fresh successful Rust/Anchor CI are still required.
- The Anchor program ID remains a development placeholder. No Devnet or
  Mainnet deployment has occurred.

## Validation

Run with Anchor CLI 1.2.2 and Solana CLI 4.1.2:

    cargo fmt --all -- --check
    cargo test --workspace
    cargo test --workspace --features devnet
    anchor build -- --features devnet
    anchor build

A passing mock-based ProgramTest suite is not proof that a CPI matches a
currently deployed DEX binary. Do not deploy, fund, merge to production, or
enable live signing until fresh CI passes, protocol account layouts and CPI
ABIs are independently verified, real-program simulations succeed, and
off-chain risk/fee controls are complete. Keep the production Live execution
lock in place.
