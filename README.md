# Quorum

I built Quorum, a full-stack voting app that helps teams and clubs pick an event date, choose a venue, or decide on a proposal. Organizers create polls and track turnout. Voters use individual links, cast one vote each, and see the aggregate tally after the poll closes.

## Demo

<a href="https://github.com/KidistZewdu/quorum-voting/releases/download/portfolio-demo/Quorum-portfolio-demo.mp4"><img src="docs/quorum-demo.jpg" alt="Quorum demo preview showing poll creation, voting by invitation, and the final tally" width="640"></a>

[Download the 88-second demo (MP4)](https://github.com/KidistZewdu/quorum-voting/releases/download/portfolio-demo/Quorum-portfolio-demo.mp4). I walk through a sample poll from setup to the final tally and show how one database transaction records the ballot and marks its invitation as used.

The distributed stack passed its end-to-end check in GitHub Actions. [View the passing run](https://github.com/KidistZewdu/quorum-voting/actions/runs/48802944851)

## Run locally

Use Git and a current Node.js 24 LTS release. The default SQLite mode runs with the built-in Node.js modules.

```powershell
git clone https://github.com/KidistZewdu/quorum-voting.git
cd quorum-voting
# Run once if .env does not exist. An existing key will be preserved.
node -e "require('node:fs').writeFileSync('.env', 'ADMIN_KEY=' + require('node:crypto').randomBytes(32).toString('hex') + '\n', { flag: 'wx', mode: 0o600 })"
npm start
```

1. Go to [Quorum](http://127.0.0.1:3000) and open the organizer workspace. Paste the value after `ADMIN_KEY=` from `.env`.
2. Create a poll with two or more options. Generate one invite link per voter and save the links before leaving the organizer view. The server returns the original links only when it creates them.
3. For a local walkthrough, paste an invite link into another tab, select an option, and submit. Use **Refresh tally** in the organizer workspace to see new votes, then close the poll. Refresh the ballot to see the final count.

The default server address is `127.0.0.1:3000`. Links generated there work on that machine. Sharing with remote participants requires a deployment on a reachable HTTPS origin. Each link grants access to whoever holds it, so distribute links individually. Quorum uses a shared organizer key for a single organizer workspace and assumes the organizer controls invite distribution.

Use `npm test` to check permissions, concurrency, result visibility, and restart persistence with disposable databases. It also checks cache authorization and outbox acknowledgment and retry behavior.

## Project layout

- [Browser UI](public/) for the organizer workspace and voter ballot.
- [Node.js backend](src/) for the HTTP API, database stores, Redis cache, and Kafka outbox worker.
- [Docker configuration](docker/) and the [distributed Compose stack](compose.distributed.yaml).
- [Automated tests](test/) and the [distributed verification script](scripts/check-distributed.js).

## Docker with SQLite and NGINX

With Docker Compose installed and `ADMIN_KEY` available in `.env` or the shell, run `docker compose up --build --wait` and visit [the NGINX entry point](http://127.0.0.1:8080). Compose starts in the background and waits for both the app and the proxy to pass their health checks. Use `docker compose down` to stop it. The Compose instance keeps its own database in the `quorum-data` volume, which survives `down`. The direct run stores its database in `data/quorum.sqlite`. Stop the direct app before copying its database and keep any SQLite sidecar files with the database. [Docker Compose startup](https://docs.docker.com/reference/cli/docker/compose/up/) · [SQLite WAL files](https://www.sqlite.org/wal.html#the_wal_file)

## Architecture

Both modes serve the same browser UI and HTTP API. Poll definitions, invite hashes, and ballots live in SQLite for the direct run and PostgreSQL for the distributed stack. [Node.js SQLite API](https://nodejs.org/download/release/v24.8.0/docs/api/sqlite.html)

Every vote starts a write transaction, checks that the poll is open and the invite is unused, marks the invite used, and inserts the ballot. The API returns success after commit. Database locks coordinate vote submission with poll closure, so a concurrent submission either commits before closure or is rejected. The ballot row contains the poll and option IDs, with no reference to the invite. Separating those records keeps invite-to-choice associations out of the application, while host operators and small turnout can still limit ballot privacy. This version is intended for informal polls.

## Distributed Docker stack

```mermaid
flowchart LR
    User[Browser] --> Proxy[NGINX]
    Proxy --> Apps[Two Node.js instances]
    Apps --> Primary[(PostgreSQL primary)]
    Apps --> Cache[(Redis)]
    Apps --> Replica[(PostgreSQL standby)]
    Primary -->|Streaming replication| Replica
    Primary -->|Poll outbox| Worker[Outbox worker]
    Worker --> Kafka[Kafka]
```

- **NGINX** load balances same-origin requests across two stateless Node.js app instances. Only NGINX publishes a host port, bound to loopback for a private pilot. [NGINX reverse proxy](https://docs.nginx.com/nginx/admin-guide/web-server/reverse-proxy/)
- **PostgreSQL** commits ballots and invite consumption on the primary. A physical streaming standby serves finalized tallies once it has replayed the exact close timestamp. The primary checks voter access every time and supplies the tally if the standby is lagging or unavailable. [PostgreSQL streaming replication](https://www.postgresql.org/docs/17/warm-standby.html#STREAMING-REPLICATION)
- **Redis** caches only finalized tallies, scoped to the poll and close timestamp, for five minutes. A cache miss or outage falls back to PostgreSQL. [Redis cache-aside](https://redis.io/docs/latest/develop/use-cases/cache-aside/)
- **Kafka** receives `poll.opened` and `poll.closed` from a separate worker. The primary commits each lifecycle event to an outbox in the same transaction as its poll change. The worker marks it published after Kafka acknowledges it. Consumers can deduplicate by `eventId` if the worker retries after a crash. Events carry only `eventId`, `type`, `pollId`, and `occurredAt`. [Apache Kafka introduction](https://kafka.apache.org/intro/) · [Transactional outbox](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html)

On a Docker Compose host, generate a dedicated environment file once, then start and verify the stack.

```powershell
node -e "const {randomBytes}=require('node:crypto'); const keys=['ADMIN_KEY','QUORUM_DB_PASSWORD','QUORUM_DB_ADMIN_PASSWORD','QUORUM_REPLICATION_PASSWORD']; require('node:fs').writeFileSync('.env.distributed', keys.map(key=>key+'='+randomBytes(32).toString('hex')).join('\n')+'\n', {flag:'wx',mode:0o600})"
docker compose --env-file .env.distributed -f compose.distributed.yaml up --build --wait
docker compose --env-file .env.distributed -f compose.distributed.yaml exec -T app-a node scripts/check-distributed.js
```

The check exercises both app instances, the NGINX route, PostgreSQL streaming, Redis, and actual Kafka delivery. It creates one closed test poll, so run it on a staging instance. Visit [Quorum through NGINX](http://127.0.0.1:8080) and use the organizer key from `.env.distributed`. Use one Compose stack at a time on port 8080.

For a disposable run on GitHub, push the workflow to the default branch and choose **Actions → Verify distributed stack → Run workflow**. The runner generates temporary credentials, runs the same check, and removes its containers and volumes afterward. [Run a workflow manually](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)

This stack starts with its own PostgreSQL database. Existing local polls live in `data/quorum.sqlite`. `docker compose --env-file .env.distributed -f compose.distributed.yaml down` stops the stack while retaining the PostgreSQL and Kafka volumes. The pilot uses one Docker host and one Kafka broker. PostgreSQL failover and replica reseeding are operator actions. Serving remote participants requires a reachable HTTPS entry point.
