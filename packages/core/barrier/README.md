# S30 target evidence

The signed target report passed. Coded plugins follow it until a later
runner change makes the report stale.

First enrol the target's Ed25519 public key in `target-key.json` through its
own reviewed PR. After that PR merges, the full target run writes the signed
`target.json` and generated `target.md`. Commit both together from a descendant
of the tested commit. The private key stays on the target. Evidence signed by
a CI fixture key cannot open the production gate.
