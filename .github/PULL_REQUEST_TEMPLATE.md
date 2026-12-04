## Summary

<!-- Describe what this PR changes and why. -->

## Type of Change

- [ ] Bug fix
- [ ] New feature
- [ ] Security hardening
- [ ] Documentation / packaging

## Verification Checklist

- [ ] `npm run lint` passes with zero errors and zero warnings (`--max-warnings=0`)
- [ ] `npm test` passes (including `test/repo-sanitization.test.js` and `test/supply-chain-pins.test.js`)
- [ ] `git diff --check` reports zero whitespace or conflict issues
- [ ] Zero runtime npm `dependencies` added to `package.json`
- [ ] Zero real secrets, tokens, private domains, or personal filesystem paths included
- [ ] If touching `setup/*`: `bash -n setup/*.sh` passes and standalone scripts fail closed without `--url` / `AGENT_LB_URL`
- [ ] If touching `clients/*`: `python3 -B -m unittest discover -s clients -p 'test_*.py' -v` passes and `EXPECTED_SHA256` updated if needed
- [ ] If touching dashboard client code: strict SHA-256 CSP and zero `innerHTML` preserved
