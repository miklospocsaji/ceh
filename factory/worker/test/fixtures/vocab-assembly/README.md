A trimmed copy of the cloud assembly `pnpm infra:synth --env test --out <dir>` gives on `vocab`'s
`master` at `c3f8fd6` (add-test-deploy task 3.3): `manifest.json` and `VocabApp-test.assets.json`
as synthesised, except for all but two feature flags; each asset's folder or file replaced by a
one-line stand-in; the template cut to its parameters and rules; the tree and the metadata
emptied. `checkAssembly` passes it.
