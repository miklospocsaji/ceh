`vocab`'s two real templates, untouched, as `pnpm infra:synth` gives them on its `master` at
`5f0dfab` with `aws-cdk-lib` 2.275.0 (add-release-checks task 1.2). `template.test.ts` and
`assembly.test.ts` check them against `targets/vocab/target.yaml`'s lists.

Regenerate them when `vocab` upgrades the CDK or its templates gain a resource type or a parameter,
in a clean clone of `vocab` at its `master`, with no AWS credentials, and record the commit here:

```bash
pnpm install --frozen-lockfile
for env in test prod; do
  pnpm infra:synth --env $env --out /tmp/vocab-$env
  cp /tmp/vocab-$env/VocabApp-$env.template.json <ceh>/factory/worker/test/fixtures/vocab-templates/
done
```

This repository is public. The templates name the target's account, its stack's domains and SSM
parameter names, all of which `target.yaml` or `vocab` itself already publish, and hold no secret
and no email address; `template.test.ts` checks for both.
