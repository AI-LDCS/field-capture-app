# Load test: how many phones can one small server take?

How many field workers can record and upload at the same time on a **4 vCPU, 8 GB** machine, how it was measured, and how to measure it again on your own server. The generator is `scripts/loadtest.mjs`.

- [Result](#result)
- [What was measured](#what-was-measured)
- [What the result does not cover](#what-the-result-does-not-cover)
- [Run it yourself](#run-it-yourself)
- [Reading the output](#reading-the-output)
- [Not yet explained](#not-yet-explained)

## Result

One run per step on a Mac (Apple silicon, Docker Desktop), the stack limited to 4 CPUs. Each simulated phone records for 2 minutes and sends about 0.5 MB/s (a 1 MB chunk every 2 seconds, 1080p at about 4 Mbit/s). Every step finished with **zero errors and no lost data**.

| Phones at once | Upload speed | Chunk upload p50 / p95 / p99 (ms) | Finalize p50 / p95 (ms) | Assembly queue empty after | Stack CPU, average / peak (% of 400) | Memory peak |
| --- | --- | --- | --- | --- | --- | --- |
| 5 | 2.3 MB/s | 24 / 49 / 115 | 24 / 75 | 2 s | 14 / 117 | 0.9 GiB |
| 10 | 4.7 MB/s | 27 / 67 / 202 | 35 / 319 | 4 s | 24 / 304 | 1.0 GiB |
| 20 | 9.3 MB/s | 24 / 66 / 492 | 83 / 558 | 11 s | 40 / 289 | 1.1 GiB |
| 40 | 18.7 MB/s | 35 / 306 / 1448 | 676 / 1955 | 110 s | 84 / 388 | 1.2 GiB |
| 80 | 36.7 MB/s | 364 / **4146** / 9911 | 102 / 197 | 91 s | 115 / 323 | 1.6 GiB |

"Stack" is the database, RustFS and the app added together; 400 means all four CPUs. Memory is the three added together, out of 8 GiB.

What this says:

- **Up to 40 phones is comfortable.** A chunk is stored well inside the 2 seconds before the next one is made (p99 at 40 phones: 1.4 seconds).
- **80 phones works but is the edge.** Nothing failed and no backlog built up, but one chunk in twenty took more than 4 seconds. A phone keeps chunks it has not sent in its own storage (IndexedDB), so a slow patch delays an upload; it does not lose data. Between 40 and 80 phones the p95 grew 14 times while the load only doubled, so do not assume that 100 phones is the next easy step. Nothing above 80 was measured.
- **Memory is not the limit.** 1.6 GiB of 8 GiB at 80 phones.
- **After a wave of recordings ends, building the videos takes minutes, not seconds.** This test used 2-minute recordings; a long walk is much larger and takes longer in proportion.
- **Network and disk must be planned separately.** 80 phones is about 300 Mbit/s of upload, and about 1.8 GB of storage per phone-hour (30 MB per minute).

Treat these as an **upper bound** for a real 4 vCPU server (see the next section).

## What was measured

Each simulated phone does what `web/src/worker/lib/uploader.ts` does: register the recording, ask what the server already has, then send chunks one after another and GPS in a batch on every 3-second tick, and finally finalize with the exact list of chunk hashes. The chunks are real: a 1080p video made with ffmpeg, cut into 1 MB slices, so the server's `ffmpeg` step has real work to do (a random-bytes upload would make the remux fail quietly and look cheap). All 160 recordings made during the test were remuxed (`recording_assembled` with `remuxed: true` in the audit log) and none failed to build.

**Pass rule for a step**, chosen before the run: chunk upload p95 below 1 second, no failed request of any kind, at most 3 chunks waiting on any phone, and every finalize accepted. 5, 10, 20 and 40 phones passed; **80 failed the first rule (p95 4.1 s)** and nothing else. The ramp stops at the first failing step.

Do not use the "upload lag" line the script prints as the pass rule. It measures from the moment a chunk is made until the server confirms it, and that includes waiting for the next 3-second tick, so it is about 3 seconds even on an idle server.

Set-up of the run above:

- Stack: `db`, `rustfs` and `app` only, with the repository's `docker-compose.cpuset.yml` giving all three the same CPUs `0-3`. The Docker VM had 10 CPUs and 7.75 GiB. No memory limit was set; memory was read from `docker stats`.
- The generator ran in its own container on CPUs `4-9`, on the stack's network, so it never competed with the stack and no Docker port forwarding sat in the path.
- Workers and assignments were created before the timed part. Phones started at random moments within 5 seconds.

## What the result does not cover

- **Not a real server.** Apple-silicon cores are faster than most cloud vCPUs (often hyperthreads), and Docker Desktop's disk is not a VPS disk. A real 4 vCPU / 8 GB machine will probably do worse; run the same script there.
- **No Caddy, no TLS.** Phones reach the app through the proxy, which does TLS on the same CPUs in production.
- **No GPU worker.** The images job was queued but nothing processed it. See [CPU affinity](cpu-affinity.md) for that side.
- **No browser, no real phone network.** There is no packet loss, retry storm or slow link; every simulated phone has a perfect connection.
- **Short recordings.** 2 minutes each, so assembly and storage were lighter than with real walks.
- **One run per step.** The assembly times in particular vary (40 phones took longer to drain than 80), so read them as an order of magnitude.
- **Not measured yet:** many recordings finalized together while other phones are still recording; `ASSEMBLY_CONCURRENCY` set to 1, 2 and 3 to compare; a burst of simultaneous logins (each Argon2id check uses about 19 MiB). The generator has commands for the first and last (`wave`, `login`). They were only smoke-tested at a tiny size (3 recordings and 3 phones; 12 logins), enough to show they run, not to say anything about capacity.

## Run it yourself

You need Docker, Node.js 22 and `ffmpeg` on the machine that runs the generator. Use a **separate Compose project name** so your own volumes and data are never touched, and a throwaway env file. The commands are for a machine with at least 8 CPUs; on a real 4 CPU server, run the generator from another machine instead.

**1. A sample video** (3 minutes of 1080p at 4 Mbit/s, 90 MB, in a fragmented MP4 like a phone's recorder produces):

```bash
mkdir -p loadtest && cd loadtest
ffmpeg -v error -y -f lavfi -i "testsrc2=size=1920x1080:rate=30,noise=alls=18:allf=t" -t 180 \
  -c:v libx264 -preset veryfast -b:v 4M -maxrate 4M -bufsize 4M -g 60 -pix_fmt yuv420p \
  -movflags frag_keyframe+empty_moov+default_base_moof sample.mp4
cd ..
```

**2. A throwaway env file** `loadtest/load.env`. Put random values in the passwords. `PUBLIC_ORIGINS` must equal the origin the generator sends, or every write fails with `bad_origin`. `IMAGE_TAG` keeps the build from re-tagging your real `latest` images.

```bash
POSTGRES_USER=fieldapp
POSTGRES_PASSWORD=<random>
POSTGRES_DB=fieldapp
ADMIN_USERNAME=loadadmin
ADMIN_PASSWORD=<random, 12 or more characters>
PUBLIC_ORIGINS=http://localhost:3100
COOKIE_SECURE=false
TRUST_PROXY=0
S3_ACCESS_KEY=<random>
S3_SECRET_KEY=<random, long>
S3_BUCKET=recordings
STACK_CPUSET=0-3
IMAGE_TAG=loadtest
```

**3. Start the stack on 4 CPUs.** The dev override only publishes ports on `127.0.0.1`.

```bash
lt() { docker compose -p fc-load --env-file loadtest/load.env -f docker-compose.yml -f docker-compose.dev.yml -f docker-compose.cpuset.yml "$@"; }
lt up -d --build db rustfs app
curl -s localhost:3100/healthz        # {"ok":true}
```

**4. The generator**, in a container on the other CPUs. `gen` is reused by every command below (a function, so it works in bash and zsh):

```bash
export ADMIN_PASSWORD=<the ADMIN_PASSWORD from load.env>
gen() { docker run --rm --network fc-load_default --cpuset-cpus 4-9 \
  -v "$PWD/loadtest":/work -v "$PWD/scripts/loadtest.mjs":/scripts/loadtest.mjs:ro -w /work \
  -e LOADTEST_DIR=/work -e ADMIN_USER=loadadmin -e ADMIN_PASS="$ADMIN_PASSWORD" \
  node:22-bookworm-slim node /scripts/loadtest.mjs "$@"; }

gen setup 80                    # creates 80 workers and a route; slow on purpose (Argon2)
gen ramp 10 120 ramp-10         # 10 phones record for 120 s, results in loadtest/results/ramp-10.json
gen ramp 20 120 ramp-20         # then 20, 40, 80 ...
```

**5. Watch the machine** while a step runs, from another terminal, and wait for assembly to finish before the next step:

```bash
docker stats --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}}' | grep fc-load
docker exec fc-load-db-1 psql -U fieldapp -d fieldapp -Atc \
  "select assembly_state, count(*) from recordings group by 1"      # pending and running must reach 0
```

`docker stats` shows CPU as a percentage of one core, so the four pinned cores are 400%. It samples slowly: a burst shorter than a few seconds can hide in an average.

**6. Throw it away:**

```bash
lt down -v        # only the fc-load project: its containers and volumes
```

The other commands, to run after `setup`:

| Command | What it does |
| --- | --- |
| `ramp <phones> <seconds> <name>` | That many phones record and upload for that long, then finalize |
| `wave <recordings> <live phones> <seconds> <name>` | `recordings` finished recordings are finalized at the same moment while `live phones` keep recording: the "everyone comes back online" case |
| `login <count> <at once> <name>` | A burst of logins, to see Argon2id's cost in CPU and memory |

## Reading the output

Per endpoint the script prints how many requests, p50 / p95 / p99 / max in milliseconds and the number of errors, and writes the same to `loadtest/results/<name>.json`.

| Endpoint | Meaning |
| --- | --- |
| `chunk_put` | Storing one chunk: the number that matters most |
| `gps_post` | One batch of GPS points (a database transaction) |
| `finalize` | Checking the manifest and starting the video build |
| `register`, `status` | Cheap calls at the start of a recording |

A `409 manifest_mismatch` on finalize is a bug in the generator or the server, not load. Any error in the output means the step failed whatever the latencies say. In a `wave` run the phones that bring a finished recording send everything at once, so their "backlog" is large by design; the 3-chunk rule applies to the live phones only.

## Not yet explained

At 80 phones the chunk upload slowed down a lot, but **the CPUs were not full**: the whole stack averaged 115% of the 400% available and peaked at 323% (the app averaged 43%, RustFS 64%, the database 8%). So "the server ran out of CPU" is not what the numbers show. Candidates that fit and were **not** checked:

- the app's single Node.js thread (one event loop does the hashing, the request handling and the S3 calls for every phone);
- RustFS write time or the Docker VM's disk;
- the database pool, which is capped at 10 connections in `server/db.ts`: a queue for a connection would slow requests without raising database CPU;
- short bursts of load that a 3-second `docker stats` average does not show.

To find out, measure event-loop delay inside the app, the time the app spends waiting on `putObject`, and the pool's waiting count during an 80-phone step. Until then, do not tune the pool size or the CPU count on this evidence alone.
