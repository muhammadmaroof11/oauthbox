# Releasing

Both workflows only run once the repository is on GitHub.

## One-time setup

0. **Repository URL.** Uncomment `[project.urls]` in `python/pyproject.toml` and add
   `"repository": {"type": "git", "url": "git+https://github.com/OWNER/oauthbox.git", "directory": "core"}`
   to `core/package.json`, with the real owner and repository name.

1. **PyPI trusted publisher.** On pypi.org, go to Your projects → Publishing → Add a new pending publisher:
   - project `oauthbox`
   - your GitHub owner and repository
   - workflow `release.yml`
   - environment `pypi`
2. **npm trusted publisher.** Publish `oauthbox` once by hand from `core/`: run `npm login`, then `npm publish --access public`.
   Then, in the package settings on npmjs.com, add a trusted publisher:
   - your GitHub repository
   - workflow `release.yml`
   - environment `npm`
3. **GitHub environments.** In the repository settings, create the environments `pypi` and `npm`.
   Adding yourself as a required reviewer on them gives a manual approval before anything is published.

## Each release

1. Set the same version in `python/pyproject.toml` and `core/package.json`.
2. Run `./scripts/verify`.
3. Commit, tag `vX.Y.Z` and push the tag. `release.yml` checks the versions, builds, and publishes to both registries.

CI (`ci.yml`) runs on every push and pull request. It tests each platform wheel on its own OS: Linux x64
and ARM, macOS Intel and Apple Silicon, Windows, and Alpine. It also tests the pure wheel with Node on Python 3.9.
