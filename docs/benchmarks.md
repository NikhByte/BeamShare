# Loopback benchmarks

These numbers come from one machine talking to itself over loopback, using Python `concurrent.futures` and `urllib.request` against `bin/beam`. They say nothing about speed between a phone and a laptop on Wi-Fi. For real-device results see [STATUS.md](../STATUS.md). The raw output is in [media/benchmark_raw.txt](media/benchmark_raw.txt).

| Test | Result |
|---|---|
| `GET /`, 200 requests, 20 workers | about 2,500 requests/s, 7 ms average, 25 ms slowest |
| `GET /api/download` with a 1 MB file, 50 requests, 10 workers | about 2,500 requests/s, 3.5 ms average, 5.8 ms slowest |
| Memory (`ps -o rss=`) | 21 MB idle, 21 MB after 50 concurrent 1 MB downloads |

The 1 MB download test also gives about 2,500 MB/s. That's memory copying on one machine, not a network speed, so don't read it as one.
