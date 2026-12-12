# Run tests on test servers

Test servers run the tests declared in your repository (`ci/reoclo/tests/<name>.yml`) on machines Reoclo creates in your own AWS or Hetzner account, or on servers you already registered. They are enabled per organization.

```bash
# A pool: where and how machines are created (--secret values are write-only)
reoclo test-pools create --name CI --credential hetzner-main --location fsn1 --server-type cx33 \
  --max-machines 4 --budget 25 --var NODE_ENV=test --secret API_TOKEN=...
reoclo test-pools ls
reoclo test-pools machines ci

# Turn tests on for a repository (organization admins; it asks first, --yes skips the question)
reoclo tests enable --repo acme/web

# Write a starter file in this repository, check it against the API, then run it
reoclo tests init unit --pool ci
reoclo tests validate
reoclo tests ls --repo acme/web --refresh
reoclo tests run unit --repo acme/web --ref main --wait

# Past runs: a run is its id or its number
reoclo tests runs --test unit --state failed
reoclo tests show 12
reoclo tests logs 12 --job build --follow
reoclo tests cancel 12
reoclo tests rerun 12
```

`--repo` takes `owner/name` or an id, and defaults to the git `origin` remote of the current checkout.

`tests run --wait` follows the run, prints each job and step as it changes with the job logs, and exits `0` when the run passes, `1` when it fails and `2` when it errors or is cancelled, so a pipeline can gate on it. Ctrl+C asks whether to cancel the run; answering no stops waiting and leaves it running (exit `130`). In CI use a machine token, because automation keys cannot call these routes.

```yaml
# GitHub Actions
- run: reoclo tests run unit --repo acme/web --ref "$GITHUB_REF_NAME" --wait
  env:
    REOCLO_MACHINE_TOKEN: ${{ secrets.REOCLO_MACHINE_TOKEN }}
```

## Always-on pools

An ephemeral pool (the default) creates a machine for each job. An always-on pool runs jobs on servers you already registered, one job per server at a time. It takes no cloud credential, location, machine type or budget, so `create` refuses those flags when `--mode always-on` is set, and refuses `--server` for an ephemeral pool.

```bash
reoclo test-pools create --name Fleet --mode always-on --server build-1 --server build-2
reoclo test-pools edit fleet --server build-2 --server build-3
reoclo test-pools get fleet
```

A pool holds 1 to 50 servers, each given by slug or id. Every server needs the build or both role and a runner connection (see [build servers](build-servers.md)). A server belongs to one test pool and never to a build pool. `edit --server` replaces the whole list. A pool's mode is set when it is created and cannot change. `get` lists the servers and how many are busy, and `ls` shows the mode of every pool.
