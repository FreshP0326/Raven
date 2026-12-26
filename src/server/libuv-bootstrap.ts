// Increase libuv's default 4-thread I/O pool before any async fs or sharp work starts,
// enabling high-concurrency thumbnail reads (e.g. SATA NCQ on HDD libraries).
if (!process.env.UV_THREADPOOL_SIZE) {
  process.env.UV_THREADPOOL_SIZE = "32";
}
