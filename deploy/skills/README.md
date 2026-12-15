# Optional skills

The service works without an external skills repository. Leave the skills
directory empty for a first installation. To load your own, follow
[the operator guide](../../docs/operating.md) and mount the resulting
directory read-only at the configured skills path.

To build a separate content image, stage only the reviewed files in
`content/` beside this Dockerfile. Keep credentials and Git history out
of the build context. The engine image itself contains no skill packages.
