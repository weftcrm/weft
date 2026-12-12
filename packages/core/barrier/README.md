# S30 target evidence

The target has no approved report yet. Coded plugins stay off for users.

The native run writes `target.json` and `target.md` here. Commit both together
from a descendant of the tested commit. CI checks the digest, generated
summary, source fingerprint and Git ancestry. A report from CI is evidence
about the native command and cannot open the target gate.
