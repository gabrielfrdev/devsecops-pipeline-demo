# devsecops-pipeline-demo

![security checks](https://github.com/gabrielfrdev/devsecops-pipeline-demo/actions/workflows/security.yml/badge.svg)

A small REST API that tracks security findings, and the pipeline that checks it on every push. I built it to practice putting security checks in front of a deploy instead of after it.

## The pipeline

Eight jobs run in parallel. Any of them can fail the build, except ZAP, which only reports.

| Job | What it looks for |
|---|---|
| gitleaks | credentials anywhere in the git history |
| npm audit | dependencies with known high or critical vulnerabilities |
| semgrep | insecure patterns in the code |
| trivy | vulnerable packages in the container image, plus a CycloneDX SBOM |
| checkov | bad settings in the Dockerfile, the workflow, and the Kubernetes manifests |
| zap | a baseline scan against the running API |
| eslint, jest | code quality and tests (70% line coverage minimum) |

In parallel the whole run takes 80 to 96 seconds. One after another, the same jobs would take about 4 minutes. That comes from three runs on 24 December 2026 ([this is one of them](https://github.com/gabrielfrdev/devsecops-pipeline-demo/actions/runs/51617277231)); the time of each job is on the run page.

Semgrep, Trivy, and Checkov send their results to the repository's Security tab.

Actions are pinned to a commit, not a tag. In March 2026 someone moved the tags of `trivy-action` to malicious code, and a pinned commit would not have been affected.

### See it block something

```bash
git switch -c try-it
npm install lodash@4.17.4
npm audit --audit-level=high   # exits with an error, same as the CI job
```

## Running it

```bash
cp .env.example .env
npm ci && npm start

# before pushing
npm run lint && npm test
```

Or `docker compose up`, which also starts Prometheus on port 9090.

Set `API_KEY` in `.env` to require the `x-api-key` header. Without it the API is open, which is only fine on your own machine.

## Using the API

```bash
# load the results of a scan
npm run ingest trivy.sarif

# what is still open, worst first
curl 'localhost:3000/findings?status=open&severity=CRITICAL'

# close one
curl -X PATCH localhost:3000/findings/1 -H 'content-type: application/json' -d '{"status":"resolved"}'
```

| Route | |
|---|---|
| `GET /findings` | filter with `severity`, `status`, `tool`; page with `limit` and `offset` |
| `POST /findings` | needs `tool`, `severity`, `title` |
| `PATCH /findings/:id` | changes `status`: `open`, `mitigating`, or `resolved` |
| `DELETE /findings/:id` | |
| `GET /findings/summary` | totals by severity and status, and `mttrHours` |
| `GET /metrics` | Prometheus format |

The import script uses the score of each rule: 9 and up is critical, 7 high, 4 medium. Without a score, as in Semgrep and Checkov, an error is high, a warning medium, and a note low. Importing a report again skips what is still open. A finding that comes back after being resolved is added as a new one.

A resolved finding gets a `closedAt`. `mttrHours` is the mean time to remediate: the average of `closedAt - createdAt` over the resolved findings, in hours. It is `null` until something is resolved, and a reopened finding stops counting.

## Kubernetes

The manifests in `k8s/` run two replicas (up to five under load) as a non-root user with a read-only filesystem and no Linux capabilities. Outgoing traffic is limited to DNS.

```bash
kubectl apply -f k8s/namespace.yaml
kubectl create secret generic findings-tracker-secrets -n findings-tracker --from-literal=api-key="$(openssl rand -hex 32)"
kubectl apply -f k8s/deployment.yaml -f k8s/service.yaml -f k8s/hpa.yaml -f k8s/networkpolicy.yaml
```

## Limits

- Findings live in memory and disappear on restart. With more than one replica, each one has its own list. A database is the next step.
- Before version 0.2.0 this repo shipped a sample AWS key and an old lodash on purpose, so the pipeline always failed. The key came from the AWS docs and still shows up in the history.
